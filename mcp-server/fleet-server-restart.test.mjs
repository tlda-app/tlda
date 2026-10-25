/**
 * A long-lived MCP keeps working across a server restart, and says why it
 * could not reach the server while the server is down.
 *
 * Drives the REAL MCP (stdio JSON-RPC) against a REAL unified server, stops the
 * server under it, starts it again on the same port, and calls `roster` the
 * whole way through. Measured 2026-10-24: today's six server restarts left some
 * agents reporting `fetch failed` from terminal/roster until their MCP was
 * restarted; that is not reproduced by a plain restart (the next call recovers),
 * and this test pins that, plus the error text that names the cause.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer, stopServer, unusedPort } from '../server/lib/unified-server-test-harness.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

test('roster recovers on the next call after the server restarts under a running MCP', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-restart-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const env = { ...process.env, HOME: home, FLEET_HARNESS: 'claude', TLDA_MCP_FLEET_ONLY: '1' }
  for (const key of Object.keys(env)) {
    if (key === 'TLDA_ENV' || key === 'TLDA_CONFIG_DIR' || key === 'TLDA_MACHINE_ID' || (key.startsWith('FLEET_') && key !== 'FLEET_HARNESS') || key.startsWith('TLDA_AGENT_')) delete env[key]
  }
  execFileSync(process.execPath, [join(ROOT, 'cli', 'tlda.mjs'), 'config', 'init'], { env, stdio: 'ignore' })
  const port = await unusedPort()
  const yaml = join(home, '.config', 'tlda', 'daemon.yaml')
  writeFileSync(yaml, readFileSync(yaml, 'utf8').replace(/5176/g, String(port)))

  const storage = { projectsDir: join(root, 'projects'), fleetDb: join(root, 'state.db') }
  let server = await startServer({ port, ...storage })
  const mcp = spawn(process.execPath, [join(ROOT, 'mcp-server', 'index.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(async () => {
    mcp.kill()
    await stopServer(server)
    rmSync(root, { recursive: true, force: true })
  })

  let buffer = ''
  const waiting = new Map()
  mcp.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      try {
        const message = JSON.parse(line)
        if (message.id && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id) }
      } catch { /* not a JSON-RPC line */ }
    }
  })
  let id = 0
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const requestId = ++id
    waiting.set(requestId, resolve)
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`)
    setTimeout(() => reject(new Error(`no answer to ${method}`)), 40_000)
  })
  const roster = async () => {
    const answer = await rpc('tools/call', { name: 'roster', arguments: {} })
    return String(answer.result?.content?.[0]?.text ?? JSON.stringify(answer.error))
  }

  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)

  assert.match(await roster(), /^Fleet: /, 'the roster reads while the server is up')

  await stopServer(server)
  const down = await roster()
  assert.match(down, /roster failed before transport ACK: fetch failed \(ECONNREFUSED\) while reaching http:\/\/localhost:\d+/,
    'while the server is down the error names the cause and the origin, not just "fetch failed"')

  server = await startServer({ port, ...storage })
  assert.match(await roster(), /^Fleet: /, 'the very next call after the server is back succeeds, with no MCP restart')
})
