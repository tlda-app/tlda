// An agent minted without a fleet id (the CLI's mint) opens its channel
// anonymous and gets its identity from the login tool. Its broker consumer must
// bind then: the channel's open ran with no identity, so nothing before login
// could start it, and without it the agent is never notified while its notices
// wait on a consumer nobody pulls.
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
const fleetId = 'fleet:bind-after-login'

test('a Claude that gets its identity from login binds its broker consumer at login', { timeout: 60_000 }, async (t) => {
  const configDir = mkdtempSync(path.join(os.tmpdir(), 'tlda-bind-after-login-'))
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
  wss.on('connection', ws => ws.on('message', raw => {
    const message = JSON.parse(String(raw))
    const result = message.type === 'login' ? { ok: true, agent: { id: fleetId, friendly_name: 'bind-after-login' } } : { ok: true }
    ws.send(JSON.stringify({ id: message.id, result }))
  }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  writeFileSync(path.join(configDir, 'daemon.yaml'), `machineId: bind-test\nenvironments:\n  default: test\n  values:\n    test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)
  Object.assign(process.env, {
    FLEET_LOCAL_ID: 'mint-bind-after-login', FLEET_MINT_ID: 'mint-bind-after-login', FLEET_TMUX_SESSION: 'fleet-bind-after-login',
    FLEET_HARNESS: 'claude', HOME: configDir, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'test', TLDA_MACHINE_ID: 'bind-test',
  })
  delete process.env.FLEET_ID
  // The daemon has recorded the mint's seat: login finds the fleet id there.
  const { MintStore } = await import('../daemon/mint-store.mjs')
  const mints = new MintStore(path.join(configDir, 'daemon-mints.sqlite'), { defaultEnvName: 'test' })
  mints.setFact('mint-bind-after-login', 'fleet_id', fleetId)
  mints.close()
  delete process.env.CODEX_THREAD_ID
  const { __closeFleetChannelForTest, __stopBrokerInboxForTest, handleFleetTool, initFleet, noteClientListedTools, noteClientRequest } = await import('./fleet-tools.mjs')
  t.after(async () => {
    await __stopBrokerInboxForTest()
    __closeFleetChannelForTest()
    for (const client of wss.clients) client.terminate()
    await new Promise(resolve => server.close(resolve))
    rmSync(configDir, { recursive: true, force: true })
  })
  initFleet({ notification: async () => {} })
  // Claude's handshake and its first request, both before the identity exists:
  // with no fleet id the channel has not opened and nothing can bind.
  noteClientListedTools()
  noteClientRequest()
  await sleep(500)
  assert.deepEqual(brokerOpens, [], 'no consumer without an identity')

  const loggedInAt = Date.now()
  const login = await handleFleetTool('login', {}, {})
  assert.equal(login.isError, undefined, login.content?.[0]?.text)
  for (const deadline = Date.now() + 5000; !brokerOpens.length && Date.now() < deadline;) await sleep(20)
  assert.ok(brokerOpens.length >= 1, 'the consumer binds once login gives the agent its identity')
  assert.ok(brokerOpens[0] - loggedInAt < 3000, `promptly (${brokerOpens[0] - loggedInAt}ms)`)
})
