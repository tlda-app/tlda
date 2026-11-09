import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const hookPath = new URL('./claude-status-hook.mjs', import.meta.url)

async function runHook(event, respond, args = []) {
  const configDir = mkdtempSync(join(tmpdir(), 'tlda-status-hook-'))
  const requests = []
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      requests.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(body) })
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(respond(JSON.parse(body))))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  writeFileSync(join(configDir, 'daemon.yaml'), `
environments:
  default: testing
  values:
    testing:
      database: http://127.0.0.1:${port}
      store: http://127.0.0.1:${port}
      licenseKey: ""
`)
  try {
    const child = spawn(process.execPath, [hookPath.pathname, ...args], {
      env: { ...process.env, FLEET_ID: 'fleet:agent', FLEET_DAEMON_KEY: 'test:testing', TLDA_CONFIG_DIR: configDir, TLDA_TOKEN: 'tok' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    child.stdin.end(JSON.stringify(event))
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const exitCode = await new Promise(resolve => child.on('close', resolve))
    return { exitCode, stdout, stderr, requests }
  } finally {
    await new Promise(resolve => server.close(resolve))
    rmSync(configDir, { recursive: true, force: true })
  }
}

const LINE = '[presence] Skip is here (browser open), viewing deck p3; reported 2 s ago.'

test('PreToolUse posts its status edge and hands the presence line to the agent', async () => {
  const { exitCode, stdout, stderr, requests } = await runHook(
    { hook_event_name: 'PreToolUse', tool_name: 'Bash' },
    () => ({ ok: true, admitted: true, presence: LINE }),
  )
  assert.equal(exitCode, 0)
  assert.equal(stderr, '')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/api/fleet/hook-status')
  assert.equal(requests[0].authorization, 'Bearer tok')
  const { at_ms: atMs, ...body } = requests[0].body
  assert.deepEqual(body, { agent_id: 'fleet:agent', hook_event_name: 'PreToolUse', activity: 'thinking', tool: 'Bash' })
  assert.ok(Number.isFinite(atMs) && atMs <= Date.now(), 'the post carries the hook observation time')
  assert.deepEqual(JSON.parse(stdout), { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: LINE } })
})

test('turn start and session start post without an activity edge and print the line', async () => {
  for (const name of ['UserPromptSubmit', 'SessionStart']) {
    const { exitCode, stdout, requests } = await runHook({ hook_event_name: name }, () => ({ ok: true, presence: LINE }))
    assert.equal(exitCode, 0)
    assert.equal(requests[0].body.activity, null)
    assert.deepEqual(JSON.parse(stdout), { hookSpecificOutput: { hookEventName: name, additionalContext: LINE } })
  }
})

test('no presence line, or a failed server, prints nothing and exits 0', async () => {
  const quiet = await runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }, () => ({ ok: true, presence: null }))
  assert.equal(quiet.exitCode, 0)
  assert.equal(quiet.stdout, '')
  const failed = await runHook({ hook_event_name: 'Stop' }, () => ({ ok: false, error: 'owning daemon unreachable' }))
  assert.equal(failed.exitCode, 0)
  assert.equal(failed.stdout, '')
})

test('presence-only mode (the Codex install) posts no activity edge and still prints the line', async () => {
  const { exitCode, stdout, requests } = await runHook(
    { hook_event_name: 'PreToolUse', tool_name: 'shell' },
    () => ({ ok: true, presence: LINE }),
    ['--presence-only'],
  )
  assert.equal(exitCode, 0)
  assert.equal(requests[0].body.activity, null)
  assert.equal(requests[0].body.tool, null)
  assert.deepEqual(JSON.parse(stdout), { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: LINE } })
})

test('Stop and StopFailure never print the line: Stop context makes Claude take another turn', async () => {
  for (const name of ['Stop', 'StopFailure']) {
    const { exitCode, stdout, requests } = await runHook({ hook_event_name: name }, () => ({ ok: true, presence: LINE }))
    assert.equal(exitCode, 0)
    assert.equal(requests[0].body.activity, 'idle')
    assert.equal(stdout, '', name)
  }
})

test('events with neither an edge nor presence post nothing', async () => {
  const { exitCode, stdout, requests } = await runHook({ hook_event_name: 'PostToolUse' }, () => ({ ok: true }))
  assert.equal(exitCode, 0)
  assert.equal(stdout, '')
  assert.equal(requests.length, 0)
})

// The hook never fails: a hook that errors would surface hook noise in the
// agent's turn. Each case below exits 0 with empty stdout without reaching a
// server.
function runBare({ env = {}, stdin = '' }) {
  return spawnSync(process.execPath, [hookPath.pathname], { input: stdin, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 15000 })
}

test('no identity, unparseable input, an unknown event or an unresolvable environment: silent', () => {
  const noId = { ...process.env }
  delete noId.FLEET_ID
  const baseEnv = { FLEET_ID: 'fleet:hook-smoke', FLEET_DAEMON_KEY: 'bogus:nosuchenv' }
  const cases = [
    spawnSync(process.execPath, [hookPath.pathname], { input: '', encoding: 'utf8', env: noId, timeout: 15000 }),
    runBare({ env: baseEnv, stdin: 'not json' }),
    ...['Whatever', 'PermissionDenied', 'PermissionRequest'].map(name =>
      runBare({ env: baseEnv, stdin: JSON.stringify({ hook_event_name: name }) })),
    runBare({ env: baseEnv, stdin: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }) }),
    runBare({ env: baseEnv, stdin: JSON.stringify({ hook_event_name: 'SessionStart' }) }),
  ]
  for (const r of cases) {
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  }
})
