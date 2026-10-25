// A woken Claude has no prompt of its own: its first turn is started by a
// notice from its broker consumer. The consumer binds once Claude has listed
// the tools (the end of its handshake) and not before, not even on the 60s
// fallback other harnesses get. Showing it again until the first tool call is
// mcp-server/lib/broker-inbox-unheard.test.mjs.
// The real fleet-tools channel against a stand-in server that records when
// the MCP opens /nats.
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { WebSocketServer } from 'ws'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const fleetId = 'fleet:bind-on-tools-listed'

test('a Claude\'s broker consumer binds when the tools are listed, and not before', { timeout: 120_000 }, async (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'tlda-bind-on-tools-listed-'))
  mkdirSync(path.join(configDir, '.claude'), { recursive: true })
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  const wss = new WebSocketServer({ noServer: true })
  const brokerOpens = []
  server.on('upgrade', (req, socket, head) => {
    if (req.url.startsWith('/nats')) {
      brokerOpens.push(Date.now())
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
  })
  let logins = 0
  wss.on('connection', ws => ws.on('message', raw => {
    const message = JSON.parse(String(raw))
    if (message.type === 'login') logins += 1
    const result = message.type === 'login' ? { ok: true, agent: { id: fleetId, friendly_name: 'bind-on-tools-listed' } } : { ok: true }
    ws.send(JSON.stringify({ id: message.id, result }))
  }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  writeFileSync(path.join(configDir, 'daemon.yaml'), `machineId: bind-test\nenvironments:\n  default: test\n  values:\n    test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)
  Object.assign(process.env, {
    FLEET_ID: fleetId, FLEET_LOCAL_ID: 'mint-bind', FLEET_MINT_ID: 'mint-bind', FLEET_TMUX_SESSION: 'fleet-bind',
    FLEET_HARNESS: 'claude', HOME: configDir, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'test', TLDA_MACHINE_ID: 'bind-test',
  })
  delete process.env.CODEX_THREAD_ID
  const { __closeFleetChannelForTest, __stopBrokerInboxForTest, initFleet, noteClientListedTools } = await import('./fleet-tools.mjs')
  t.after(async () => {
    await __stopBrokerInboxForTest()
    __closeFleetChannelForTest()
    for (const client of wss.clients) client.terminate()
    await new Promise(resolve => server.close(resolve))
    rmSync(configDir, { recursive: true, force: true })
  })
  initFleet({ notification: async () => {} })
  for (const deadline = Date.now() + 5000; !logins && Date.now() < deadline;) await sleep(20)
  assert.equal(logins, 1, 'the MCP logged its channel in on its own')

  // Past the 60s fallback other harnesses get.
  await sleep(62_000)
  assert.deepEqual(brokerOpens, [], 'no broker consumer before Claude has listed the tools')

  const listedAt = Date.now()
  noteClientListedTools()
  for (const deadline = Date.now() + 5000; !brokerOpens.length && Date.now() < deadline;) await sleep(20)
  assert.ok(brokerOpens.length >= 1, 'the consumer binds once the tools are listed')
  assert.ok(brokerOpens[0] - listedAt < 3000, `promptly (${brokerOpens[0] - listedAt}ms)`)
})
