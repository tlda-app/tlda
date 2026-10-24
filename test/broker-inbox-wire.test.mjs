// The agent inbox over JetStream, end to end: a real nats-server running the
// shipped config/examples/nats-server.conf, the real tlda server with token
// gating on and the broker configured, and the real MCP (fleet-tools) whose
// harness notices are recorded. Covers the /nats route's gate, what a client
// may do on the broker, mail queued while the agent was away, control ahead of
// a backlog, one notice per message with both paths live, a republish past
// the duplicate window, and redelivery after a refused surface and a crash.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const HAVE_NATS = spawnSync(NATS_SERVER, ['--version']).status === 0

const SENDER = 'fleet:inbox-sender'
const LIVE = 'fleet:inbox-live'
const OTHER = 'fleet:inbox-other'
const ENV_NAME = 'broker-inbox-test'
const TOKEN = randomBytes(24).toString('hex')
const BROKER_PASSWORD = randomBytes(24).toString('hex')

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitUntil(check, what, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`)
    await sleep(50)
  }
}

const root = mkdtempSync(join(tmpdir(), 'tlda-broker-inbox-'))
const configDir = join(root, 'config')
mkdirSync(configDir, { recursive: true })
const tldaPort = await unusedPort()
const natsPort = await unusedPort()
const wsPort = await unusedPort()

writeFileSync(join(configDir, 'daemon.yaml'), [
  'environments:', `  default: ${ENV_NAME}`, '  values:', `    ${ENV_NAME}:`,
  `      database: http://127.0.0.1:${tldaPort}`, `      store: http://127.0.0.1:${tldaPort}`, '      licenseKey: ""', '',
].join('\n'))
writeFileSync(join(configDir, 'server.yaml'), [
  'tokenGating: true',
  'tokensFromEnvironmentOnly: true',
  'broker:',
  `  url: nats://127.0.0.1:${natsPort}`,
  '  user: tlda-server',
  '  passwordEnv: TLDA_BROKER_PASSWORD',
  `  clientWebsocketUrl: ws://127.0.0.1:${wsPort}`,
  '  inboxMaxBytes: 8388608',
  '  inboxMaxAge: 2h',
  '  duplicateWindow: 2s',
  '',
].join('\n'))
const natsConf = join(root, 'nats-server.conf')
writeFileSync(natsConf, readFileSync(join(import.meta.dirname, '..', 'config', 'examples', 'nats-server.conf'), 'utf8')
  .replaceAll('@PORT@', String(natsPort))
  .replaceAll('@WEBSOCKET_PORT@', String(wsPort))
  .replaceAll('@STORE_DIR@', join(root, 'jetstream')))

const dbPath = join(root, 'fleet.sqlite')
// The MCP under test is this process: it reads these at import.
Object.assign(process.env, { TLDA_CONFIG_DIR: configDir, TLDA_ENV: ENV_NAME, FLEET_ID: LIVE, FLEET_HARNESS: 'claude', TLDA_TOKEN: TOKEN })
const { FleetStore } = await import('../server/lib/fleet-store.mjs')
{
  const seed = new FleetStore(dbPath, { taskDoc: false })
  const stamp = '2026-10-24T00:00:00.000Z'
  for (const id of [SENDER, LIVE, OTHER]) {
    await seed.upsertAgent({ id, friendly_name: id.slice(6), labels: [], registered_at: stamp, last_seen: stamp, dead: false, human: false })
  }
  // The slot every minted agent holds, so the old path notifies LIVE exactly as
  // it would a real agent and step 5 runs both paths at once.
  seed.addSubscription({ owner: LIVE, query: 'to:me', notificationPolicy: 'immediate', createdBy: LIVE, adapter: 'mint' })
  seed.close()
}
const { initFleet, __closeFleetChannelForTest, __stopBrokerInboxForTest } = await import('../mcp-server/fleet-tools.mjs')
const { createBrokerInbox, brokerSocketUrl } = await import('../mcp-server/lib/broker-inbox.mjs')
const { connect } = await import('@nats-io/transport-node')
const { wsconnect } = await import('@nats-io/nats-core')
const { jetstream, jetstreamManager } = await import('@nats-io/jetstream')
const { inboxDurable } = await import('../shared/fleet-inbox-subjects.mjs')

function sendChat(ws, payload, tempId = randomUUID()) {
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off('message', onMessage); reject(new Error('no chat reply within 20s')) }, 20_000)
    const onMessage = raw => {
      let message
      try { message = JSON.parse(raw.toString()) } catch { return }
      if (message.id !== id) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      if (message.error) reject(new Error(`chat refused: ${JSON.stringify(message.error)}`))
      else resolve(message.result)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ type: 'chat', id, _tempId: tempId, from: SENDER, ...payload }))
  })
}

test('agent inbox over the broker, end to end', { skip: !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)` }, async t => {
  const output = { nats: '', tlda: '' }
  const nats = spawn(NATS_SERVER, ['-c', natsConf], { env: { ...process.env, TLDA_BROKER_PASSWORD: BROKER_PASSWORD }, stdio: ['ignore', 'pipe', 'pipe'] })
  nats.stderr.on('data', chunk => { output.nats += chunk })
  const shimPath = join(root, 'setpriority-eacces-shim.cjs')
  writeFileSync(shimPath, `
const os = require('node:os')
const originalSetPriority = os.setPriority
os.setPriority = (...args) => {
  try { return originalSetPriority.apply(os, args) } catch (error) {
    if (error?.info?.code === 'EACCES' || /EACCES/.test(error?.message || '')) return
    throw error
  }
}
`)
  const tlda = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..'),
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(tldaPort),
      PROJECTS_DIR: join(root, 'projects'), TLDA_FLEET_DB: dbPath,
      TLDA_CONFIG_DIR: configDir, TLDA_ENV: ENV_NAME, TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      TLDA_TOKEN_RW: TOKEN, TLDA_BROKER_PASSWORD: BROKER_PASSWORD,
      NODE_OPTIONS: [`--require=${shimPath}`, process.env.NODE_OPTIONS].filter(Boolean).join(' '),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  tlda.stdout.on('data', chunk => { output.tlda += chunk })
  tlda.stderr.on('data', chunk => { output.tlda += chunk })
  const inboxes = []
  let senderWs, admin
  t.after(async () => {
    for (const inbox of inboxes) await inbox.stop()
    await __stopBrokerInboxForTest()
    __closeFleetChannelForTest()
    senderWs?.close()
    await admin?.close()
    tlda.kill('SIGKILL')
    nats.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  })

  await waitUntil(() => output.tlda.includes('[broker] connected'), `the tlda server to connect to the broker (server output: ${output.tlda.slice(-2000)})`, 90_000)
  admin = await connect({ servers: `nats://127.0.0.1:${natsPort}`, user: 'tlda-server', pass: BROKER_PASSWORD })
  const jsm = await jetstreamManager(admin)
  senderWs = new WebSocket(`ws://127.0.0.1:${tldaPort}/ws/fleet?token=${TOKEN}`)
  await new Promise((resolve, reject) => { senderWs.once('open', resolve); senderWs.once('error', reject) })
  const natsUrl = brokerSocketUrl(`ws://127.0.0.1:${tldaPort}`, TOKEN)

  // 1. /nats is behind the token check like any other route.
  const refused = await new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${tldaPort}/nats`)
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode))
    ws.once('open', () => { ws.close(); resolve('open') })
    ws.once('error', () => {})
  })
  assert.equal(refused, 401)

  // 2. Through /nats a client is the restricted user: it cannot publish mail
  // or delete the stream.
  const client = await wsconnect({ servers: natsUrl })
  await assert.rejects(jetstream(client).publish(`inbox.${LIVE}.msg`, 'forged', { timeout: 3000 }))
  await assert.rejects((await jetstreamManager(client, { checkAPI: false })).streams.delete('INBOX'))
  assert.equal((await jsm.streams.info('INBOX')).config.name, 'INBOX', 'the stream survived the refused delete')
  await client.close()

  // 3. Mail while the agent's MCP is not running: three ordinary, one urgent.
  const backlog = []
  for (const text of ['backlog one', 'backlog two', 'backlog three']) {
    const result = await sendChat(senderWs, { message: text, to: LIVE })
    assert.deepEqual(result.broker, { published: 1, duplicate: 0, failed: [] })
    backlog.push({ text, id: result.event_ids[0] })
  }
  const stop = await sendChat(senderWs, { message: 'stop now', to: LIVE, metadata: { priority: 'urgent' } })
  assert.deepEqual(stop.broker, { published: 1, duplicate: 0, failed: [] })

  // 4. The MCP starts. Each notice takes the harness 150ms, so the backlog
  // takes ~450ms to drain; the stop is consumed separately and lands early.
  const notices = []
  // The live message in step 5 is held for 900ms (under the MCP's 1s notice
  // timeout), so its two deliveries -- old path and broker -- overlap.
  initFleet({ notification: async ({ params }) => { await sleep(params.content.includes('live while connected') ? 900 : 150); notices.push(params) } })
  const messageNotices = () => notices.filter(n => n.meta?.event_type !== 'flush')
  const has = text => messageNotices().filter(n => n.content.includes(text)).length
  await waitUntil(() => ['backlog one', 'backlog two', 'backlog three', 'stop now'].every(text => has(text) >= 1), `all four notices (got ${JSON.stringify(notices.map(n => n.content))})`)
  for (const text of ['backlog one', 'backlog two', 'backlog three', 'stop now']) assert.equal(has(text), 1, `one notice for "${text}"`)
  const order = messageNotices().map(n => n.content)
  assert.ok(order.findIndex(c => c.includes('stop now')) < order.findIndex(c => c.includes('backlog three')), `stop not behind the backlog: ${JSON.stringify(order)}`)

  // Delivered means acknowledged: nothing pending or awaiting ack.
  for (const cls of ['ctl', 'msg']) {
    await waitUntil(async () => {
      const info = await jsm.consumers.info('INBOX', inboxDurable(LIVE, cls))
      return info.num_ack_pending === 0 && info.num_pending === 0
    }, `${cls} consumer for ${LIVE} to be fully acknowledged`)
  }

  // 5. A live message with both paths running reaches the harness once.
  const live = await sendChat(senderWs, { message: 'live while connected', to: LIVE })
  const liveSentAt = Date.now()
  assert.equal(live.broker.published, 1)
  await waitUntil(() => has('live while connected') >= 1, 'the live notice')
  await sleep(1500)
  assert.equal(has('live while connected'), 1, `exactly one notice: ${JSON.stringify(messageNotices().map(n => n.content))}`)

  // 6. A surface the harness refuses is handed back and comes again.
  const refusedOnce = await sendChat(senderWs, { message: 'refused once', to: OTHER })
  assert.equal(refusedOnce.broker.published, 1)
  const otherSeen = []
  let refusals = 0
  const otherSurfaced = new Set()
  const other = createBrokerInbox({
    url: natsUrl, agentId: OTHER, bindRetryMs: 200, redeliverAfterFailureMs: 300,
    surface: async payload => {
      if (otherSurfaced.has(payload.event_id)) return true
      if (payload.text === 'refused once' && refusals === 0) { refusals++; return false }
      otherSeen.push(payload.text)
      otherSurfaced.add(payload.event_id)
      return true
    },
  })
  inboxes.push(other)
  await other.start()
  await waitUntil(() => otherSeen.includes('refused once'), 'the refused message to come again')
  assert.equal(refusals, 1)
  assert.deepEqual(otherSeen, ['refused once'])
  await other.stop()

  // 7. A consumer that dies holding a message without acknowledging it: the
  // broker delivers it again after its ack wait (30s) to the next consumer.
  const crashed = await sendChat(senderWs, { message: 'held by a crash', to: OTHER })
  assert.equal(crashed.broker.published, 1)
  let held = false
  const dying = createBrokerInbox({
    url: natsUrl, agentId: OTHER, bindRetryMs: 200,
    surface: () => { held = true; return new Promise(() => {}) },
  })
  await dying.start()
  await waitUntil(() => held, 'the first consumer to take the message')
  await dying.stop()
  const afterCrash = []
  const recovered = createBrokerInbox({
    url: natsUrl, agentId: OTHER, bindRetryMs: 200,
    surface: async payload => {
      if (otherSurfaced.has(payload.event_id)) return true
      afterCrash.push(payload.text)
      otherSurfaced.add(payload.event_id)
      return true
    },
  })
  inboxes.push(recovered)
  await recovered.start()
  await waitUntil(() => afterCrash.includes('held by a crash'), 'redelivery after the crash', 45_000)
  assert.deepEqual(afterCrash, ['held by a crash'])

  // 8. A retry past the broker's duplicate window (2s here) is published again,
  // and the MCP drops it rather than surfacing it twice. Sent more than a
  // minute after the original, so the old path's one-minute memory has let it
  // go and only the MCP's own record of surfaced events can catch it.
  await sleep(Math.max(0, liveSentAt + 61_000 - Date.now()))
  const firstTempRetry = await sendChat(senderWs, { message: 'live while connected', to: LIVE }, live._tempId)
  assert.deepEqual(firstTempRetry.event_ids, live.event_ids)
  assert.deepEqual(firstTempRetry.broker, { published: 1, duplicate: 0, failed: [] }, 'past the window the broker stores it again')
  await waitUntil(async () => (await jsm.consumers.info('INBOX', inboxDurable(LIVE, 'msg'))).num_ack_pending === 0 && (await jsm.consumers.info('INBOX', inboxDurable(LIVE, 'msg'))).num_pending === 0, 'the republished copy to be acknowledged')
  assert.equal(has('live while connected'), 1, 'the republished copy was not surfaced again')
})
