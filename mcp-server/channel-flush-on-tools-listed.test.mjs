// A woken Claude has no prompt of its own: its first turn is started by the
// MCP's unread-mail notice. That notice waits for Claude to list the tools
// (the end of its handshake) and is repeated until the agent calls a tool.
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
const fleetId = 'fleet:flush-on-tools-listed'

test('the unread notice waits for the tool listing, repeats, and stops at the first tool call', { timeout: 180_000 }, async (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'tlda-flush-on-tools-listed-'))
  mkdirSync(path.join(configDir, '.claude'), { recursive: true })
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req)))
  let logins = 0
  wss.on('connection', ws => ws.on('message', raw => {
    const message = JSON.parse(String(raw))
    if (message.type === 'login') logins += 1
    const result = message.type === 'login'
      ? { ok: true, agent: { id: fleetId, friendly_name: 'flush-on-tools-listed' } }
      : message.type === 'my-task' ? { messages: [{ id: 41, read: false }, { id: 42, read: false }] } : { ok: true }
    ws.send(JSON.stringify({ id: message.id, result }))
  }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  writeFileSync(path.join(configDir, 'daemon.yaml'), `machineId: flush-test\nenvironments:\n  default: test\n  values:\n    test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)
  Object.assign(process.env, {
    FLEET_ID: fleetId, FLEET_LOCAL_ID: 'mint-flush', FLEET_MINT_ID: 'mint-flush', FLEET_TMUX_SESSION: 'fleet-flush',
    FLEET_HARNESS: 'claude', HOME: configDir, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'test', TLDA_MACHINE_ID: 'flush-test',
  })
  delete process.env.CODEX_THREAD_ID
  t.after(async () => {
    for (const client of wss.clients) client.terminate()
    await new Promise(resolve => server.close(resolve))
    rmSync(configDir, { recursive: true, force: true })
  })

  const notices = []
  const { __closeFleetChannelForTest, initFleet, noteClientListedTools, noteClientRequest } = await import('./fleet-tools.mjs')
  t.after(() => __closeFleetChannelForTest())
  initFleet({ notification: async (n) => { if (n.method === 'notifications/claude/channel') notices.push({ at: Date.now(), text: n.params.content }) } })
  for (const deadline = Date.now() + 5000; !logins && Date.now() < deadline;) await sleep(20)
  assert.equal(logins, 1, 'the MCP logged its channel in on its own')

  // Past the 60s fallback other harnesses get: a Claude hears nothing before it lists.
  await sleep(62_000)
  assert.deepEqual(notices, [], 'nothing is announced before Claude has listed the tools')

  const listedAt = Date.now()
  noteClientListedTools()
  for (const deadline = Date.now() + 3000; !notices.length && Date.now() < deadline;) await sleep(20)
  assert.equal(notices.length, 1, 'announced once the tools were listed')
  assert.match(notices[0].text, /2 unread item\(s\)/)
  assert.ok(notices[0].at - listedAt < 2000, `promptly (${notices[0].at - listedAt}ms)`)

  // No tool call: Claude may not have been listening yet, so it is said again.
  for (const deadline = Date.now() + 20_000; notices.length < 2 && Date.now() < deadline;) await sleep(100)
  assert.equal(notices.length, 2, 'repeated while no tool has been called')
  const gap = notices[1].at - notices[0].at
  assert.ok(gap >= 14_000 && gap < 20_000, `after about 15s (${gap}ms)`)

  // The agent's turn calls a tool: the repetition stops.
  noteClientRequest()
  await sleep(33_000)
  assert.equal(notices.length, 2, 'nothing more after the first tool call')
})
