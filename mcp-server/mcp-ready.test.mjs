/**
 * The real MCP records Claude's tool listing where the launcher waits for it
 * (shared/mcp-ready.mjs): not on start, not on initialize, on tools/list.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

test('the MCP records the tool listing, and only the tool listing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mcp-ready-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const readyFile = join(root, 'ready', 'session.json')
  const env = { ...process.env, HOME: home, FLEET_HARNESS: 'claude', TLDA_MCP_FLEET_ONLY: '1' }
  for (const key of Object.keys(env)) {
    if (key === 'TLDA_ENV' || key === 'TLDA_CONFIG_DIR' || key === 'TLDA_MACHINE_ID' || (key.startsWith('FLEET_') && key !== 'FLEET_HARNESS') || key.startsWith('TLDA_AGENT_')) delete env[key]
  }
  execFileSync(process.execPath, [join(ROOT, 'cli', 'tlda.mjs'), 'config', 'init'], { env, stdio: 'ignore' })
  env.FLEET_MCP_READY_FILE = readyFile
  const mcp = spawn(process.execPath, [join(ROOT, 'mcp-server', 'index.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => {
    mcp.kill()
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
    setTimeout(() => reject(new Error(`no answer to ${method}`)), 20_000)
  })

  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  assert.equal(existsSync(readyFile), false, 'an initialized MCP whose tools nobody has asked for is not ready')

  const listed = await rpc('tools/list', {})
  assert.ok(listed.result.tools.some((tool) => tool.name === 'login'), 'tools/list still answers with the tools')
  const record = JSON.parse(readFileSync(readyFile, 'utf8'))
  assert.equal(record.pid, mcp.pid)
  assert.ok(Date.parse(record.listedAt) > 0)
})
