import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createCloudJoin } from './cloud-join.mjs'
import { createCloudLaunch } from './cloud-launch.mjs'
import { cloudSessionFleetId } from '../../shared/cloud-session-identity.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-cloud-launch-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')
const machines = { 'claude-cloud-a': { provider: 'claude', accountContext: '/accounts/a' } }

function fixture(t, queueCli) {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const calls = [], logged = []
  const launch = createCloudLaunch({ machines, fleetStore: store, cloudJoin: createCloudJoin({ machines, fleetStore: store }), log: line => logged.push(line),
    queueCli: async request => { calls.push(request); return queueCli(request, calls.length) } })
  return { store, calls, logged, launch }
}
const SECRET = 'prompt-or-token-sk-should-never-appear'
const message = promise => promise.then(() => assert.fail('launch succeeded'), error => error.message)
const created = session => async () => ({ stdout: JSON.stringify({ ok: true, session_id: session }), stderr: '', exitCode: 0 })

test('two launches under one name start one session', async t => {
  let release
  const gate = new Promise(done => { release = done })
  const { calls, launch } = fixture(t, async () => { await gate; return created('session_once')() })
  const first = launch({ launchedBy: 'fleet:launcher', machine: 'claude-cloud-a', name: 'twin', prompt: 'go' })
  await assert.rejects(launch({ launchedBy: 'fleet:launcher', machine: 'claude-cloud-a', name: 'twin', prompt: 'go' }), /^Error: refused: name "twin" is unavailable: another launch under it is in progress/)
  release()
  assert.equal((await first).agent_id, cloudSessionFleetId('session_once'))
  assert.equal(calls.length, 1)
  await assert.rejects(launch({ launchedBy: 'fleet:launcher', machine: 'claude-cloud-a', name: 'twin', prompt: 'go' }), /name "twin" is unavailable: .*"kind":"friendly_name"/)
  assert.equal(calls.length, 1, 'a held name never reaches the CLI')
})

test('a CLI that gives no answer is an unknown outcome, not retried', async t => {
  const { calls, launch } = fixture(t, async () => { throw Object.assign(new Error('killed ' + SECRET), { signal: 'SIGTERM' }) })
  const text = await message(launch({ launchedBy: 'fleet:launcher', machine: 'claude-cloud-a', name: 'lost', prompt: 'go' }))
  assert.match(text, /^unknown-outcome: .* gave no answer \(SIGTERM\); a session may have been created; not retried$/)
  assert.equal(calls.length, 1)
})

test('an answer naming a session is kept as a possible creation even when the CLI failed', async t => {
  const { store, logged, launch } = fixture(t, async (request, n) => ({ stdout: JSON.stringify({ ok: n === 1, error: SECRET, session_id: 'session_maybe' + n, [SECRET]: 1 }), stderr: SECRET, exitCode: n === 1 ? 3 : 0 }))
  for (const expected of [/exited 3 but named session session_maybe1/, /exited 0 answering ok=false but named session session_maybe2/]) {
    const text = await message(launch({ launchedBy: 'fleet:launcher', machine: 'claude-cloud-a', name: 'maybe', prompt: SECRET }))
    assert.match(text, /^unknown-outcome: /); assert.match(text, expected)
    assert.match(text, new RegExp(`joins as ${cloudSessionFleetId(text.match(/session_maybe\d/)[0])}; not claimed, not retried$`))
    assert.ok(!text.includes(SECRET), text)
  }
  assert.equal(await store.getAgent(cloudSessionFleetId('session_maybe1')), null, 'an uncertain session is not claimed')
  assert.ok(logged.length === 2 && logged.every(line => !line.includes(SECRET)), logged.join('\n'))
  assert.match(logged[0], /exit 3; stdout \d+ chars, JSON fields ok,session_id,error known, 1 other; stderr \d+ chars$/)
})

test('malformed output is an unknown outcome; a JSON answer without a session is no-session', async t => {
  const { store, logged, launch } = fixture(t, async (request, n) => n === 1
    ? { stdout: 'not json ' + SECRET, stderr: SECRET, exitCode: 0 }
    : { stdout: JSON.stringify({ ok: false, error: SECRET }), stderr: SECRET, exitCode: 1 })
  const malformed = await message(launch({ launchedBy: 'fleet:launcher', machine: 'claude-cloud-a', name: 'refused', prompt: 'go' }))
  assert.match(malformed, /^unknown-outcome: .* exited 0 without a JSON answer; a session may have been created; not retried$/)
  const refused = await message(launch({ launchedBy: 'fleet:launcher', machine: 'claude-cloud-a', name: 'refused', prompt: 'go' }))
  assert.match(refused, /^no-session: .* exited 1 answering ok=false and named no session$/)
  for (const text of [malformed, refused, ...logged]) assert.ok(!text.includes(SECRET), text)
  assert.match(logged[0], /stdout \d+ chars, not JSON/)
  assert.deepEqual(await store.getLiveAgentsByFriendlyName('refused'), [])
})

test('a created session whose registration fails is reported with its session and agent', async t => {
  const { store, launch } = fixture(t, created('session_taken'))
  await store.upsertAgent({ id: cloudSessionFleetId('session_taken'), friendly_name: 'unrelated', human: false, dead: false })
  await assert.rejects(launch({ launchedBy: 'fleet:launcher', machine: 'claude-cloud-a', name: 'orphan', prompt: 'go' }),
    new RegExp(`^Error: registration-incomplete: launched https://claude.ai/code/session_taken, but its registration as ${cloudSessionFleetId('session_taken')} named "orphan" failed: .*did not join from cloud session`))
  // The name is free again once the failed launch has ended.
  assert.deepEqual(await store.getLiveAgentsByFriendlyName('orphan'), [])
})


test('a launch without the identity that asked for it is refused before any CLI call', async t => {
  const { calls, launch } = fixture(t, created('session_never'))
  await assert.rejects(launch({ machine: 'claude-cloud-a', name: 'anon', prompt: 'go' }), /^Error: refused: a launch needs the logged-in identity that asked for it$/)
  assert.equal(calls.length, 0)
})

test('the launcher is recorded on the launched row', async t => {
  const { store, launch } = fixture(t, created('session_recorded'))
  const launched = await launch({ launchedBy: 'fleet:launcher', machine: 'claude-cloud-a', name: 'recorded', prompt: 'go' })
  assert.equal(launched.launched_by, 'fleet:launcher')
  assert.equal((await store.getAgent(launched.agent_id)).metadata.launched_by, 'fleet:launcher')
})
