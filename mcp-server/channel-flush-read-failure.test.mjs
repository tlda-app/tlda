// The unread read behind the notice can fail; the notice is then tried again
// on the same backoff rather than dropped with the mail unread.
// The real fleet-tools channel against a stand-in fleet socket holding unread
// mail; the MCP server object records what Claude would be sent.
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { WebSocketServer } from 'ws'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const fleetId = 'fleet:flush-read-failure'

test('a failed unread read is retried, and the notice still goes out', { timeout: 60_000 }, async (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'tlda-flush-on-tools-listed-'))
  mkdirSync(path.join(configDir, '.claude'), { recursive: true })
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req)))
  let logins = 0
  let reads = 0
  const handshakes = []
  const verbs = []
  wss.on('connection', (ws, req) => {
    handshakes.push({ authorization: req.headers.authorization, tokenInUrl: new URL(req.url, 'http://localhost').searchParams.has('token') })
    ws.on('message', raw => {
    const message = JSON.parse(String(raw))
    verbs.push(message.type)
    if (message.type === 'login') logins += 1
    if (message.type === 'my-task' && ++reads === 1) {
      ws.send(JSON.stringify({ id: message.id, error: { message: 'database is locked' } }))
      return
    }
    const result = message.type === 'login'
      ? { ok: true, agent: { id: fleetId, friendly_name: 'flush-on-tools-listed' } }
      : message.type === 'my-task' ? { messages: [{ id: 41, read: false }, { id: 42, read: false }] } : { ok: true }
    ws.send(JSON.stringify({ id: message.id, result }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  writeFileSync(path.join(configDir, 'daemon.yaml'), `machineId: flush-test\nenvironments:\n  default: test\n  values:\n    test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)
  Object.assign(process.env, {
    FLEET_ID: fleetId, FLEET_LOCAL_ID: 'mint-flush', FLEET_MINT_ID: 'mint-flush', FLEET_TMUX_SESSION: 'fleet-flush',
    FLEET_HARNESS: 'claude', HOME: configDir, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'test', TLDA_MACHINE_ID: 'flush-test',
    TLDA_TOKEN: 'mcp-header-wire-test',
  })
  delete process.env.CODEX_THREAD_ID
  t.after(async () => {
    for (const client of wss.clients) client.terminate()
    await new Promise(resolve => server.close(resolve))
    rmSync(configDir, { recursive: true, force: true })
  })

  const notices = []
  const { __closeFleetChannelForTest, initFleet, noteClientListedTools, noteClientRequest, handleFleetTool } = await import('./fleet-tools.mjs')
  t.after(() => __closeFleetChannelForTest())
  initFleet({ notification: async (n) => { if (n.method === 'notifications/claude/channel') notices.push({ at: Date.now(), text: n.params.content }) } })
  for (const deadline = Date.now() + 5000; !logins && Date.now() < deadline;) await sleep(20)
  assert.equal(logins, 1, 'the MCP logged its channel in on its own')
  await handleFleetTool('thread', { message_id: 1, env: 'test' })
  assert.ok(verbs.includes('event-by-id'), 'the explicit environment uses the one-shot wire')
  assert.ok(handshakes.length >= 2, 'both channel and one-shot handshakes reached the server')
  for (const handshake of handshakes) {
    assert.equal(handshake.authorization, 'Bearer mcp-header-wire-test')
    assert.equal(handshake.tokenInUrl, false)
  }

  const listedAt = Date.now()
  noteClientListedTools()
  for (const deadline = Date.now() + 25_000; !notices.length && Date.now() < deadline;) await sleep(100)
  assert.equal(reads >= 2, true, `read again after the failure (${reads} reads)`)
  assert.equal(notices.length, 1, 'announced after the failed read')
  assert.match(notices[0].text, /2 unread item\(s\)/)
  const after = notices[0].at - listedAt
  assert.ok(after >= 14_000 && after < 20_000, `on the first retry, about 15s after the tools were listed (${after}ms)`)
  noteClientRequest()
})
