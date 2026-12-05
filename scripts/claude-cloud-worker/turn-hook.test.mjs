import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { reportHook } from './turn-hook.mjs'

const environment = { CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'session_example', TLDA_FLEET_SERVER: 'https://example.ts.net', TLDA_HOSTED_RECIPIENT: 'fleet:worker', TLDA_HOSTED_TOKEN: 'x'.repeat(64) }

test('documented common hook prompt_id correlates both phases; one scoped request, no prompt/transcript transport', async () => {
  const calls = []
  const fetch = async (url, options) => {
    const body = JSON.parse(options.body); calls.push({ url, options, body })
    return new Response(JSON.stringify({ id: body.id, result: { resultType: 'complete', structuredContent: { recipient_id: 'fleet:worker', hosted_thread_id: 'session_example', applied: true } } }), { headers: { 'content-type': 'application/json' } })
  }
  for (const hook_event_name of ['UserPromptSubmit', 'Stop']) await reportHook({ session_id: 'local-session-id', prompt_id: 'same-prompt-uuid', hook_event_name, prompt: 'private input', last_assistant_message: 'private output', transcript_path: '/private/transcript' }, environment, fetch)
  assert.equal(calls.length, 2, 'one request for each hook, no binding probe/retry')
  assert.deepEqual(calls.map(x => x.body.params.arguments.phase), ['start', 'end'])
  for (const c of calls) {
    assert.equal(c.body.params.arguments.prompt_id, 'same-prompt-uuid')
    assert.equal(c.body.params.arguments.hosted_thread_id, 'session_example')
    assert.equal(c.options.headers.Authorization, 'Bearer ' + environment.TLDA_HOSTED_TOKEN)
    assert.equal(c.options.headers['X-Tlda-Hosted-Thread'], 'session_example')
    assert.doesNotMatch(c.options.body, /private input|private output|transcript|recipient_id/)
    assert.equal(c.options.redirect, 'error')
  }
  await assert.rejects(reportHook({ hook_event_name: 'Stop' }, environment, fetch), /prompt_id/)
  assert.equal(calls.length, 2)
  assert.deepEqual(await reportHook(null, {}, () => { throw Error('must not fetch') }), { skipped: true })
})

test('turn hook resolves its own session despite an inherited recipient and refuses a wrong session', async () => {
  const input = { hook_event_name: 'Stop', prompt_id: 'one' }
  for (const TLDA_HOSTED_RECIPIENT of ['fleet:parent', undefined]) {
    const env = { ...environment, TLDA_HOSTED_RECIPIENT }
    const response = thread => async (_url, options) => {
      assert.equal(options.headers['X-Tlda-Hosted-Thread'], 'session_example')
      return new Response(JSON.stringify({ id: JSON.parse(options.body).id, result: { resultType: 'complete', structuredContent: { recipient_id: 'fleet:own-session', hosted_thread_id: thread, applied: true } } }), { headers: { 'content-type': 'application/json' } })
    }
    assert.equal((await reportHook(input, env, response('session_example'))).recipient_id, 'fleet:own-session')
    await assert.rejects(reportHook(input, env, response('session_parent')), /not confirmed/)
  }
})

test('refused reports do not retry and hook diagnostics never echo secrets or block the turn', async () => {
  let calls = 0
  await assert.rejects(reportHook({ hook_event_name: 'Stop', prompt_id: 'one' }, environment, async () => { calls++; return new Response('secret response', { status: 401 }) }), /refused/)
  assert.equal(calls, 1)
  const command = resolve('scripts/claude-cloud-worker/turn-hook.mjs')
  const result = spawnSync(process.execPath, [command], { input: 'not JSON ' + environment.TLDA_HOSTED_TOKEN, encoding: 'utf8', env: { ...process.env, ...environment } })
  assert.equal(result.status, 0)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr.trim(), 'tlda turn report failed; roster evidence was not confirmed')
  const absent = spawnSync(process.execPath, [command], { input: 'not JSON', encoding: 'utf8', env: { PATH: process.env.PATH } })
  assert.equal(absent.status, 0); assert.equal(absent.stdout + absent.stderr, '')
})

test('actual setup installs user hooks once and preserves unrelated settings', t => {
  const home = mkdtempSync(join(tmpdir(), 'cloud-worker-setup-')); t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, '.claude')); mkdirSync(join(home, 'bin'))
  const original = { keep: { value: true }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'existing-hook' }] }] } }
  const settings = join(home, '.claude/settings.json'); writeFileSync(settings, JSON.stringify(original))
  // The stand-in claude records each call and the directory it ran in.
  writeFileSync(join(home, 'bin/claude'), `#!/bin/sh\nprintf '%s\\t%s\\n' "$PWD" "$*" >> "${join(home, 'claude-calls.log')}"\nexit 0\n`, { mode: 0o755 })
  // setup.sh installs dependencies in the checkout it lives in, which is right
  // in a cloud container and destructive here: `npm ci` empties node_modules,
  // and a worktree's node_modules is often a link to the canonical checkout's.
  // This test covers the hook merge, so the install commands are stand-ins.
  for (const tool of ['npm', 'npx']) writeFileSync(join(home, 'bin', tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  for (let i = 0; i < 2; i++) {
    const run = spawnSync('bash', ['scripts/claude-cloud-worker/setup.sh'], { env: { ...process.env, HOME: home, PATH: join(home, 'bin') + ':' + process.env.PATH }, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
  }
  // The tlda MCP server is registered at user scope and, inside the
  // repository, at local scope, which outranks the repository's own .mcp.json.
  const repo = resolve('.')
  const adds = readFileSync(join(home, 'claude-calls.log'), 'utf8').trim().split('\n')
    .map(line => line.split('\t')).filter(([, args]) => args.startsWith('mcp add tlda'))
  assert.equal(adds.length, 4, 'two runs, two registrations each')
  for (const [cwd, args] of adds) assert.match(args, /join\.mjs$/)
  assert.ok(adds.some(([, args]) => args.startsWith('mcp add tlda --scope user')))
  const local = adds.filter(([, args]) => args.startsWith('mcp add tlda --scope local'))
  assert.equal(local.length, 2)
  for (const [cwd] of local) assert.equal(cwd, repo, 'local scope is written for the repository')
  // The installed SessionStart hook runs the checkout's own copy, after
  // bringing that checkout (cached with the environment) to origin's main, in
  // a cloud session only.
  const hookFile = join(home, '.claude/hooks/tlda-tailnet.sh')
  const stub = readFileSync(hookFile, 'utf8')
  assert.match(stub, new RegExp(`REPO="${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`))
  assert.match(stub, /\[ "\$\{CLAUDE_CODE_REMOTE:-\}" = true \] && .*update-checkout\.sh" "\$REPO"/)
  assert.match(stub, /HOOK_SOURCE="\$REPO\/scripts\/claude-cloud-worker\/tailnet-hook\.sh"/)
  assert.match(stub, /exec bash "\$HOOK_SOURCE"/)
  const ran = spawnSync(hookFile, [], { env: { PATH: process.env.PATH }, encoding: 'utf8' })
  assert.equal(ran.status, 0, 'outside a cloud session the repository hook exits quietly')
  assert.equal(ran.stdout, '')
  const installed = JSON.parse(readFileSync(settings, 'utf8'))
  assert.deepEqual(installed.keep, original.keep)
  assert.deepEqual(installed.hooks.Stop[0], original.hooks.Stop[0])
  assert.equal(installed.hooks.SessionStart.length, 1)
  assert.equal(installed.hooks.UserPromptSubmit.length, 1)
  assert.equal(installed.hooks.Stop.length, 2)
  for (const event of ['UserPromptSubmit', 'Stop']) {
    const hook = installed.hooks[event].at(-1).hooks[0]
    assert.match(hook.command, /--use-env-proxy .*turn-hook\.mjs/)
    assert.equal(hook.timeout, 15)
    assert.doesNotMatch(hook.command, /TLDA_HOSTED_TOKEN=/)
  }
})
