import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { agentHookCommand, writeHookAuthHeader } from './agent-hook-command.mjs'

// The hook command runs under sh, as Claude and Codex run it, against a real
// HTTP server: what it prints is exactly what the agent receives.
function runCommand(command, input) {
  return new Promise(resolve => {
    const child = spawn('sh', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('close', code => resolve({ code, stdout, stderr }))
    child.stdin.end(input)
  })
}

async function withServer(respond, fn) {
  const requests = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      requests.push({ url: req.url, authorization: req.headers.authorization, body })
      respond(req, res, body)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`, requests)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

const OUTPUT = '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"[presence] Skip is here (browser open)."}}'

test('the hook posts the payload with the token header and prints the response exactly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hook-cmd-'))
  try {
    const headerFile = writeHookAuthHeader(dir, 'tok')
    assert.equal(statSync(headerFile).mode & 0o777, 0o600)
    assert.equal(readFileSync(headerFile, 'utf8'), 'Authorization: Bearer tok\n')
    await withServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(OUTPUT) }, async (api, requests) => {
      const command = agentHookCommand({ api, fleetId: 'fleet:a', headerFile })
      const payload = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: "it's quoted" })
      const { code, stdout, stderr } = await runCommand(command, payload)
      assert.equal(code, 0)
      assert.equal(stdout, OUTPUT)
      assert.equal(stderr, '')
      assert.equal(requests[0].url, '/api/fleet/agent-hook?agent=fleet%3Aa')
      assert.equal(requests[0].authorization, 'Bearer tok')
      assert.equal(requests[0].body, payload)
      assert.doesNotMatch(command, /tok/, 'the token is not on the command line')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('presence-only adds the mode', () => {
  const command = agentHookCommand({ api: 'https://example.ts.net', fleetId: 'fleet:a', presenceOnly: true })
  assert.match(command, /agent-hook\?agent=fleet%3Aa&mode=presence-only/)
})

test('a server error or an unreachable server prints nothing and exits 0', async () => {
  await withServer((req, res) => { res.statusCode = 502; res.end('{"ok":false,"error":"owning daemon unreachable"}') }, async api => {
    const { code, stdout, stderr } = await runCommand(agentHookCommand({ api, fleetId: 'fleet:a' }), '{}')
    assert.deepEqual({ code, stdout, stderr }, { code: 0, stdout: '', stderr: '' })
  })
  const down = await runCommand(agentHookCommand({ api: 'http://127.0.0.1:9', fleetId: 'fleet:a' }), '{}')
  assert.deepEqual(down, { code: 0, stdout: '', stderr: '' })
})

test('the DNS alias pins the tailnet name to its address', () => {
  const command = agentHookCommand({ api: 'https://tlda.example.ts.net', fleetId: 'fleet:a', dnsAlias: { host: 'tlda.example.ts.net', address: '100.64.0.1' } })
  assert.match(command, /--resolve 'tlda\.example\.ts\.net:443:100\.64\.0\.1'/)
})

test('a missing header file stays silent: no output, exit 0, presence simply absent', async () => {
  await withServer((req, res) => { res.statusCode = 204; res.end() }, async (api, requests) => {
    const command = agentHookCommand({ api, fleetId: 'fleet:a', headerFile: '/nonexistent/agent-hook-auth.header' })
    const result = await runCommand(command, '{}')
    assert.deepEqual(result, { code: 0, stdout: '', stderr: '' })
  })
})

test('no fleet identity or server: no hook', () => {
  assert.equal(agentHookCommand({ api: 'https://example.ts.net', fleetId: null }), null)
  assert.equal(agentHookCommand({ api: null, fleetId: 'fleet:a' }), null)
})
