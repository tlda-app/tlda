import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const hookPath = new URL('./claude-status-hook.mjs', import.meta.url)

async function runHook(event, respond) {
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
    const child = spawn(process.execPath, [hookPath.pathname], {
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
  assert.deepEqual(requests[0].body, { agent_id: 'fleet:agent', hook_event_name: 'PreToolUse', activity: 'thinking', tool: 'Bash' })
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

test('events with neither an edge nor presence post nothing', async () => {
  const { exitCode, stdout, requests } = await runHook({ hook_event_name: 'PostToolUse' }, () => ({ ok: true }))
  assert.equal(exitCode, 0)
  assert.equal(stdout, '')
  assert.equal(requests.length, 0)
})
