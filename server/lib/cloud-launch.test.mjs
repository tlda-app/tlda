import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createCloudJoin } from './cloud-join.mjs'
import { createCloudLaunch, providerCause } from './cloud-launch.mjs'
import { createRoutineFire } from './claude-cloud-executors.mjs'
import { cloudSessionFleetId, validateCloudMachinesConfig } from '../../shared/cloud-session-identity.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-cloud-launch-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')
const machines = {
  'claude-cloud-a': { provider: 'claude', accountContext: '/accounts/a', launch: { routineId: 'trig_launchA', tokenEnv: 'TLDA_LAUNCH_TOKEN_A' } },
  'claude-cloud-nolaunch': { provider: 'claude', accountContext: '/accounts/b' },
  'muse-cloud-dev': { provider: 'muse' },
}
const SECRET = 'prompt-or-token-sk-should-never-appear'
const BY = 'fleet:launcher'

function fixture(t, fire) {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const calls = [], logged = []
  const launch = createCloudLaunch({ machines, fleetStore: store, cloudJoin: createCloudJoin({ machines, fleetStore: store }), log: line => logged.push(line),
    fireRoutine: async request => { calls.push(request); return fire(request, calls.length) } })
  return { store, calls, logged, launch }
}
const fired = session => async () => ({ status: 200, body: JSON.stringify({ type: 'routine_fire', claude_code_session_id: session, claude_code_session_url: `https://claude.ai/code/${session}` }) })
const message = promise => promise.then(() => assert.fail('launch succeeded'), error => error.message)
const message_ = message
const args = (name, extra = {}) => ({ launchedBy: BY, machine: 'claude-cloud-a', name, prompt: 'go', ...extra })

test('a launch fires the machine routine once with the prompt, then claims, names and attributes the agent', async t => {
  const { store, calls, launch } = fixture(t, fired('session_fired'))
  const launched = await launch(args('fired', { prompt: 'Your first task.' }))
  assert.deepEqual(calls, [{ routineId: 'trig_launchA', tokenEnv: 'TLDA_LAUNCH_TOKEN_A', text: 'Your first task.' }])
  const id = cloudSessionFleetId('session_fired')
  assert.deepEqual(launched, { agent_id: id, name: 'fired', session_id: 'session_fired', session_url: 'https://claude.ai/code/session_fired', launched_by: BY })
  const row = await store.getAgent(id)
  assert.equal(row.friendly_name, 'fired')
  assert.equal(row.metadata.cloud_session_id, 'session_fired')
  assert.equal(row.metadata.cloud_machine, 'claude-cloud-a')
  assert.equal(row.metadata.launched_by, BY)
})

test('refusals before any fire: no caller, no machine, no launch routine, no prompt, an oversized prompt', async t => {
  const { calls, launch } = fixture(t, fired('session_never'))
  for (const [request, pattern] of [
    [{ ...args('anon'), launchedBy: undefined }, /^refused: a launch needs the logged-in identity that asked for it$/],
    [args('x', { machine: 'claude-cloud-typo' }), /^refused: "claude-cloud-typo" is not a configured cloud machine/],
    [args('x', { machine: 'muse-cloud-dev' }), /^refused: cloud machine muse-cloud-dev uses provider "muse"; cloud_launch routines are only supported for provider "claude"$/],
    [args('x', { machine: 'claude-cloud-nolaunch' }), /^refused: cloud machine claude-cloud-nolaunch has no launch routine \(server.yaml cloudMachines.claude-cloud-nolaunch.launch\)$/],
    [args('x', { prompt: ' ' }), /^refused: a first prompt is required/],
    [args('x', { prompt: 'x'.repeat(65537) }), /^refused: the first prompt is 65537 characters; the routine fire API accepts at most 65536$/],
  ]) assert.match(await message(launch(request)), pattern)
  assert.equal(calls.length, 0)
})

test('two launches under one name fire once', async t => {
  let release
  const gate = new Promise(done => { release = done })
  const { calls, launch } = fixture(t, async () => { await gate; return fired('session_once')() })
  const first = launch(args('twin'))
  assert.match(await message(launch(args('twin'))), /^refused: name "twin" is unavailable: another launch under it is in progress$/)
  release()
  assert.equal((await first).agent_id, cloudSessionFleetId('session_once'))
  assert.match(await message(launch(args('twin'))), /^refused: name "twin" is unavailable: .*"kind":"friendly_name"/)
  assert.equal(calls.length, 1, 'a held name never fires')
})

test('documented refusals create no session; their messages carry status and error type only', async t => {
  const answers = [[400, 'invalid_request_error'], [401, 'authentication_error'], [403, 'permission_error'], [404, 'not_found_error']]
  const { store, logged, launch } = fixture(t, async (request, n) => n <= answers.length
    ? { status: answers[n - 1][0], body: JSON.stringify({ type: 'error', error: { type: answers[n - 1][1], message: SECRET } }) }
    : { status: 429, body: JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: SECRET } }), retryAfter: 1200 })
  for (const [status, type] of answers) {
    const text = await message(launch(args('refused', { prompt: SECRET })))
    assert.equal(text, `refused: routine trig_launchA for claude-cloud-a answered HTTP ${status} ${type}${status === 400 ? ' (likely cause: other)' : ''}; no session was created`)
  }
  assert.equal(await message(launch(args('refused'))), 'refused: routine trig_launchA for claude-cloud-a answered HTTP 429 rate_limit_error; no session was created; the fire limit resets after 1200s')
  for (const line of logged) assert.ok(!line.includes(SECRET), line)
  assert.deepEqual(await store.getLiveAgentsByFriendlyName('refused'), [])
})

test('an answer without a session, a server error, or no answer is an unknown outcome, never retried', async t => {
  const answers = [
    async () => ({ status: 200, body: 'not json ' + SECRET }),
    async () => ({ status: 200, body: JSON.stringify({ type: 'routine_fire', claude_code_session_id: 'not-a-session' }) }),
    async () => ({ status: 500, body: JSON.stringify({ type: 'error', error: { type: 'api_error', message: SECRET } }) }),
    async () => ({ status: 503, body: '' }),
    async () => { throw Object.assign(new Error('timed out ' + SECRET), { name: 'TimeoutError' }) },
  ]
  const { calls, logged, launch } = fixture(t, (request, n) => answers[n - 1]())
  const texts = []
  for (let i = 0; i < answers.length; i++) texts.push(await message(launch(args(`lost${i}`))))
  assert.match(texts[0], /^unknown-outcome: .* answered HTTP 200 without a session id; a session may have been created; not retried$/)
  assert.match(texts[1], /answered HTTP 200 without a session id/)
  assert.match(texts[2], /^unknown-outcome: .* answered HTTP 500 api_error; a session may have been created; not retried$/)
  assert.match(texts[3], /answered HTTP 503;/)
  assert.match(texts[4], /^unknown-outcome: .* gave no answer \(TimeoutError\); a session may have been created; not retried$/)
  for (const text of [...texts, ...logged]) assert.ok(!text.includes(SECRET), text)
  assert.equal(calls.length, answers.length, 'one fire per launch')
})

test('a missing fire token is a refusal: nothing was sent', async t => {
  const fire = createRoutineFire({ environment: {}, fetchImpl: async () => assert.fail('fetched without a token') })
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const launch = createCloudLaunch({ machines, fleetStore: store, cloudJoin: createCloudJoin({ machines, fleetStore: store }), fireRoutine: fire, log: () => {} })
  assert.equal(await message(launch(args('tokenless'))), 'refused: routine trig_launchA for claude-cloud-a was not fired: the server has no TLDA_LAUNCH_TOKEN_A (the routine\'s fire token)')
})

test('the fire executor sends the documented request with the token from the named variable', async () => {
  const requests = []
  const fire = createRoutineFire({ environment: { TLDA_LAUNCH_TOKEN_A: 'sk-ant-oat01-test' }, fetchImpl: async (url, init) => {
    requests.push({ url, init })
    return new Response(JSON.stringify({ type: 'routine_fire', claude_code_session_id: 'session_x' }), { status: 200, headers: { 'retry-after': 'x' } })
  } })
  const answer = await fire({ routineId: 'trig_launchA', tokenEnv: 'TLDA_LAUNCH_TOKEN_A', text: 'hello' })
  assert.equal(requests[0].url, 'https://api.anthropic.com/v1/claude_code/routines/trig_launchA/fire')
  assert.equal(requests[0].init.method, 'POST')
  assert.deepEqual(requests[0].init.headers, { authorization: 'Bearer sk-ant-oat01-test', 'anthropic-version': '2023-06-01', 'content-type': 'application/json' })
  assert.equal(requests[0].init.body, '{"text":"hello"}')
  assert.equal(requests[0].init.redirect, 'error')
  assert.deepEqual(answer, { status: 200, body: JSON.stringify({ type: 'routine_fire', claude_code_session_id: 'session_x' }), retryAfter: null })
})

test('an undocumented error type is reported as unknown_error, never as response text', async t => {
  const { logged, launch } = fixture(t, async () => ({ status: 400, body: JSON.stringify({ type: 'error', error: { type: 'prompt_or_token_sk_leak', message: SECRET } }) }))
  const text = await message(launch(args('odd')))
  assert.equal(text, 'refused: routine trig_launchA for claude-cloud-a answered HTTP 400 unknown_error (likely cause: other); no session was created')
  assert.ok(logged.every(line => !line.includes('prompt_or_token')), logged.join('\n'))
})

test('a session id in any non-success answer is kept and the outcome is uncertain, not refused', async t => {
  const answers = [
    { status: 401, body: JSON.stringify({ type: 'error', error: { type: 'authentication_error' }, claude_code_session_id: 'session_odd1' }) },
    { status: 200, body: JSON.stringify({ type: 'something_else', claude_code_session_id: 'session_odd2' }) },
    { status: 503, body: JSON.stringify({ claude_code_session_id: 'session_odd3' }) },
  ]
  const { store, calls, launch } = fixture(t, async (request, n) => answers[n - 1])
  for (let i = 1; i <= answers.length; i++) {
    const text = await message(launch(args(`odd${i}`)))
    assert.match(text, new RegExp(`^unknown-outcome: .* but named session session_odd${i} \\(https://claude.ai/code/session_odd${i}\\); if it exists it joins as ${cloudSessionFleetId(`session_odd${i}`)}; not claimed, not retried$`))
    assert.equal(await store.getAgent(cloudSessionFleetId(`session_odd${i}`)), null, 'an uncertain session is not claimed')
  }
  assert.equal(calls.length, answers.length, 'never re-fired')
})

test('a created session whose registration fails is reported with its session and agent', async t => {
  const { store, launch } = fixture(t, fired('session_taken'))
  await store.upsertAgent({ id: cloudSessionFleetId('session_taken'), friendly_name: 'unrelated', human: false, dead: false })
  assert.match(await message(launch(args('orphan'))),
    new RegExp(`^registration-incomplete: launched https://claude.ai/code/session_taken, but its registration as ${cloudSessionFleetId('session_taken')} named "orphan" failed: .*did not join from cloud session`))
  assert.deepEqual(await store.getLiveAgentsByFriendlyName('orphan'), [])
})

test('the launch block of a cloud machine is validated where server.yaml is read', () => {
  const base = { provider: 'claude', accountContext: '/a' }
  assert.doesNotThrow(() => validateCloudMachinesConfig({ m: base }))
  assert.doesNotThrow(() => validateCloudMachinesConfig({ m: { ...base, launch: { routineId: 'trig_abc', tokenEnv: 'TLDA_LAUNCH_TOKEN' } } }))
  assert.throws(() => validateCloudMachinesConfig({ m: { ...base, launch: { routineId: 'routine_abc', tokenEnv: 'T' } } }), /launch.routineId must be the routine's trig_… id/)
  assert.throws(() => validateCloudMachinesConfig({ m: { ...base, launch: { routineId: 'trig_abc', tokenEnv: 'sk-ant-oat01-raw' } } }), /launch.tokenEnv must be TLDA_LAUNCH_TOKEN or TLDA_LAUNCH_TOKEN_<NAME>/)
  assert.throws(() => validateCloudMachinesConfig({ m: { ...base, launch: { routineId: 'trig_abc', tokenEnv: 'T', token: 'x' } } }), /launch supports only routineId and tokenEnv/)
  for (const tokenEnv of ['OWNER_TOKEN', 'HOME', 'NODE_OPTIONS', 'TLDA_LAUNCH_TOKENX', 'TLDA_LAUNCH_TOKEN_']) {
    assert.throws(() => validateCloudMachinesConfig({ m: { ...base, launch: { routineId: 'trig_abc', tokenEnv } } }), /tokenEnv must be TLDA_LAUNCH_TOKEN/, tokenEnv)
  }
  assert.doesNotThrow(() => validateCloudMachinesConfig({ m: { ...base, launch: { routineId: 'trig_abc', tokenEnv: 'TLDA_LAUNCH_TOKEN_DAVID' } } }))
})

test('a refusal names the documented cause its message gives, and never the message itself', async t => {
  const said = [
    ['Routine is paused; resume it to accept fires.', 'routine_paused'],
    ['Unsupported anthropic-version header: 2023-01-01', 'unsupported_version'],
    ['text exceeds the maximum length of 65,536 characters', 'text_too_long'],
    [`Something new happened with ${SECRET} and sk-ant-oat01-${'z'.repeat(30)}`, 'other'],
  ]
  const { logged, launch } = fixture(t, async (request, n) => ({ status: 400, body: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: said[n - 1][0] } }) }))
  for (const [message, cause] of said) {
    const text = await message_(launch(args(`cause-${cause}`)))
    assert.equal(text, `refused: routine trig_launchA for claude-cloud-a answered HTTP 400 invalid_request_error (likely cause: ${cause}); no session was created`)
    assert.ok(!text.includes(message))
  }
  for (const line of logged) assert.ok(!line.includes(SECRET) && !line.includes('sk-ant-oat01-') && !line.includes('Routine is paused'), line)
  // Messages that share a word with a cause but are not it.
  for (const [text, cause] of [
    ['Concurrent fire count exceeds limit', 'other'],
    ['request id 1655367 invalid', 'other'],
    ['Routine is not paused', 'other'],
    ['Routine is unpaused but misconfigured', 'other'],
    ['The text field must be at most 65,536 characters', 'text_too_long'],
    ['text is too long', 'text_too_long'],
  ]) assert.equal(providerCause({ error: { message: text } }), cause, text)
  assert.equal(providerCause({}), null)
  assert.equal(providerCause({ error: { type: 'x' } }), null)
})

test('a cloud machine may name the daemon that holds its app surface, as machine:env only', async () => {
  const { validateCloudMachinesConfig } = await import('../../shared/cloud-session-identity.mjs')
  const entry = { provider: 'claude', accountContext: '/cloud' }
  assert.equal(validateCloudMachinesConfig({ c: { ...entry, appSurfaceDaemon: 'mini:testing' } }).c.appSurfaceDaemon, 'mini:testing')
  for (const bad of ['mini', '', 'Mini:testing', 7]) {
    assert.throws(() => validateCloudMachinesConfig({ c: { ...entry, appSurfaceDaemon: bad } }), /appSurfaceDaemon must be a daemon key/)
  }
})
