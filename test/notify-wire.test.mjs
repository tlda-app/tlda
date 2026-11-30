// Agent notifications over the broker, end to end: a real nats-server running
// the shipped config/examples/nats-server.conf, the real tlda server with token
// gating on, the real MCP (fleet-tools) with its harness notices recorded, and
// a daemon socket recording what the server asks of it.
//
// The model under test (Skip, 2026-10-24): mail is directed, an agent is
// notified when its subscription matches, and sleep is transparent -- a
// notification to an agent nobody is reading for wakes it through its daemon.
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

const SENDER = 'fleet:notify-sender'
const LIVE = 'fleet:notify-live'
const SLEEPER = 'fleet:notify-sleeper'
const TARGET = 'fleet:notify-target'
const OBSERVER = 'fleet:notify-observer'
const UNSUBSCRIBED = 'fleet:notify-unsubscribed'
const BATCHED = 'fleet:notify-batched'
const DEAD = 'fleet:notify-dead'
const OTHER = 'fleet:notify-other'
const ENV_NAME = 'notify-wire-test'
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
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${typeof what === 'function' ? what() : what}`)
    await sleep(50)
  }
}

const root = mkdtempSync(join(tmpdir(), 'tlda-notify-wire-'))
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
  '  maxBytes: 8388608',
  '  maxAge: 2h',
  '  duplicateWindow: 2m',
  '  ackWait: 30s',
  '',
].join('\n'))
const natsConf = join(root, 'nats-server.conf')
writeFileSync(natsConf, readFileSync(join(import.meta.dirname, '..', 'config', 'examples', 'nats-server.conf'), 'utf8')
  .replaceAll('@PORT@', String(natsPort))
  .replaceAll('@WEBSOCKET_PORT@', String(wsPort))
  .replaceAll('@STORE_DIR@', join(root, 'jetstream')).replaceAll('@SERVER_PASSWORD@', BROKER_PASSWORD))

const dbPath = join(root, 'fleet.sqlite')
// The MCP under test is this process: it reads these at import.
Object.assign(process.env, { TLDA_CONFIG_DIR: configDir, TLDA_ENV: ENV_NAME, FLEET_ID: LIVE, FLEET_HARNESS: 'claude', TLDA_TOKEN: TOKEN })
// Run from an agent session, these name that session: its daemon route, which
// the test server refuses, and its tmux pane, whose notice-gate state on disk
// would suppress this test's notices as already read.
delete process.env.FLEET_DAEMON_KEY
delete process.env.FLEET_TMUX_SESSION
const { FleetStore } = await import('../server/lib/fleet-store.mjs')
{
  const seed = new FleetStore(dbPath, { taskDoc: false })
  const stamp = new Date().toISOString()
  for (const id of [SENDER, LIVE, SLEEPER, TARGET, OBSERVER, UNSUBSCRIBED, BATCHED, DEAD, OTHER]) {
    // A real agent's name is one of its labels; subscriptions match labels.
    await seed.upsertAgent({ id, friendly_name: id.slice(6), labels: [id.slice(6)], registered_at: stamp, last_seen: stamp, dead: id === DEAD, human: false })
  }
  // The slot every minted agent holds. UNSUBSCRIBED deliberately has none.
  for (const id of [LIVE, SLEEPER, TARGET, DEAD, OTHER]) seed.ensureSubscription({ owner: id, query: 'to:me', notificationPolicy: 'immediate' })
  seed.ensureSubscription({ owner: BATCHED, query: 'to:me', notificationPolicy: 'batch(2s)' })
  // An observer: matches mail addressed to TARGET, which never names it.
  seed.ensureSubscription({ owner: OBSERVER, query: 'to:notify-target', notificationPolicy: 'immediate' })
  for (const id of [LIVE, SLEEPER, TARGET, OBSERVER, UNSUBSCRIBED, BATCHED, DEAD, OTHER]) seed.setAgentDaemonRoute(id, 'mini:testing')
  seed.close()
}
const { initFleet, noteClientRequest, __closeFleetChannelForTest, __stopBrokerInboxForTest } = await import('../mcp-server/fleet-tools.mjs')
const { createBrokerInbox, brokerSocketUrl } = await import('../mcp-server/lib/broker-inbox.mjs')
const { connect } = await import('@nats-io/transport-node')
const { wsconnect } = await import('@nats-io/nats-core')
const { jetstream, jetstreamManager } = await import('@nats-io/jetstream')
const { NOTIFY_STREAM, notifyDurable } = await import('../shared/fleet-notify-subjects.mjs')
const { openBrokerDaemon } = await import('../server/lib/test-support/broker-daemon.mjs')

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

// The daemon side, connected the way a real one is: through the server's /nats
// with the tlda token. Every RPC the server sends this machine is recorded.
const openDaemon = rpcs => openBrokerDaemon({ brokerHttpUrl: `http://127.0.0.1:${tldaPort}`, token: TOKEN, dir: root, rpcs, reply: () => ({ ok: true, acted: false }) })

test('agent notifications over the broker, end to end', { skip: !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)` }, async t => {
  const output = { tlda: '' }
  const nats = spawn(NATS_SERVER, ['-c', natsConf], { env: { ...process.env, TLDA_BROKER_PASSWORD: BROKER_PASSWORD }, stdio: 'ignore' })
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
      // Plain HTTP, whatever certificate this machine has: the test speaks ws://.
      TLDA_TLS_CERT: join(root, 'no-cert.pem'), TLDA_TLS_KEY: join(root, 'no-key.pem'),
      NODE_OPTIONS: [`--require=${shimPath}`, process.env.NODE_OPTIONS].filter(Boolean).join(' '),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  tlda.stdout.on('data', chunk => { output.tlda += chunk })
  tlda.stderr.on('data', chunk => { output.tlda += chunk })
  const inboxes = []
  let senderWs, admin, daemon
  t.after(async () => {
    for (const inbox of inboxes) await inbox.stop()
    await __stopBrokerInboxForTest()
    __closeFleetChannelForTest()
    senderWs?.close()
    await daemon?.close()
    await admin?.close()
    tlda.kill('SIGKILL')
    nats.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  })

  await waitUntil(() => output.tlda.includes('[broker] connected'), () => `the tlda server to connect to the broker (server output: ${output.tlda.slice(-2000)})`, 90_000)
  admin = await connect({ servers: `nats://127.0.0.1:${natsPort}`, user: 'tlda-server', pass: BROKER_PASSWORD })
  const jsm = await jetstreamManager(admin)
  const rpcs = []
  daemon = await openDaemon(rpcs)
  const health = await fetch(`http://127.0.0.1:${tldaPort}/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } }).then(r => r.json())
  assert.equal(health.broker, 'up', `health: ${JSON.stringify(health)}`)
  senderWs = new WebSocket(`ws://127.0.0.1:${tldaPort}/ws/fleet?token=${TOKEN}`)
  await new Promise((resolve, reject) => { senderWs.once('open', resolve); senderWs.once('error', reject) })
  const natsUrl = brokerSocketUrl(`ws://127.0.0.1:${tldaPort}`, TOKEN)
  const symptomsFor = agentId => rpcs.filter(r => r.op === 'notification-symptom' && r.params.agent_id === agentId).map(r => r.params.symptom)
  // What an agent's own consumer holds, read once without acknowledging.
  const held = async (agentId, cls) => {
    const consumer = await jetstream(admin).consumers.get(NOTIFY_STREAM[cls], notifyDurable(agentId, cls)).catch(() => null)
    if (!consumer) return []
    const out = []
    for await (const m of await consumer.fetch({ max_messages: 20, expires: 1000 })) out.push(m.json())
    return out
  }

  // 1. /nats is behind the token check like any other route.
  const refused = await new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${tldaPort}/nats`)
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode))
    ws.once('open', () => { ws.close(); resolve('open') })
    ws.once('error', () => {})
  })
  assert.equal(refused, 401)

  // 2. Through /nats a client is the restricted user: it cannot publish a
  // notification or delete a stream.
  const client = await wsconnect({ servers: natsUrl })
  await assert.rejects(jetstream(client).publish(`notify.${LIVE}.msg`, JSON.stringify({ v: 2, recipient: LIVE, text: 'forged' }), { timeout: 3000 }))
  await assert.rejects((await jetstreamManager(client, { checkAPI: false })).streams.delete(NOTIFY_STREAM.msg))
  assert.equal((await jsm.streams.info(NOTIFY_STREAM.msg)).config.name, NOTIFY_STREAM.msg, 'the stream survived the refused delete')
  await client.close()

  // 3. Mail while LIVE's MCP is not running: three ordinary, one urgent. Its
  // daemon is told nobody is reading, once per notification.
  for (const text of ['backlog one', 'backlog two', 'backlog three']) assert.ok((await sendChat(senderWs, { message: text, to: LIVE })).ok)
  assert.ok((await sendChat(senderWs, { message: 'stop now', to: LIVE, metadata: { priority: 'urgent' } })).ok)
  await waitUntil(() => symptomsFor(LIVE).length === 4, () => `four wake reports for ${LIVE} (got ${JSON.stringify(symptomsFor(LIVE))})`)
  assert.deepEqual(symptomsFor(LIVE), ['no-channel', 'no-channel', 'no-channel', 'no-channel'])

  // 4. The MCP starts and the harness calls in. Ordinary mail arrives as one
  // notice, the newest, saying how much is waiting; the urgent one by itself.
  const notices = []
  initFleet({ notification: async ({ params }) => { notices.push(params.content) } })
  // Until the harness makes its first call it may not be listening, and a notice
  // shown then is acknowledged and lost; so none is consumed before it.
  await sleep(2000)
  assert.deepEqual(notices, [], 'no notice before the harness calls in')
  noteClientRequest()
  await waitUntil(() => notices.length >= 2, () => `two notices (got ${JSON.stringify(notices)})`)
  await sleep(1000)
  assert.equal(notices.length, 2, `exactly two notices: ${JSON.stringify(notices)}`)
  assert.ok(notices.some(n => n.includes('backlog three') && n.includes('(3 unread)')), `the newest ordinary notice with the count: ${JSON.stringify(notices)}`)
  assert.ok(notices.some(n => n.includes('stop now') && n.includes('(4 unread)')), `the urgent notice: ${JSON.stringify(notices)}`)
  assert.ok(notices.every(n => n.startsWith('📬')), 'every notice carries the marker')
  for (const cls of ['ctl', 'msg']) {
    await waitUntil(async () => {
      const info = await jsm.consumers.info(NOTIFY_STREAM[cls], notifyDurable(LIVE, cls))
      return info.num_ack_pending === 0 && info.num_pending === 0
    }, `${cls} notifications for ${LIVE} to be acknowledged`)
  }

  // 5. A live message while the MCP reads: one notice, and no wake report.
  const reportsBefore = symptomsFor(LIVE).length
  assert.ok((await sendChat(senderWs, { message: 'live while connected', to: LIVE })).ok)
  await waitUntil(() => notices.some(n => n.includes('live while connected')), 'the live notice')
  await sleep(1000)
  assert.equal(notices.filter(n => n.includes('live while connected')).length, 1)
  assert.equal(symptomsFor(LIVE).length, reportsBefore, 'a read inbox is not reported to the daemon')

  // 6. Sleep is transparent: mail to an agent nobody is reading wakes it.
  assert.ok((await sendChat(senderWs, { message: 'wake up', to: SLEEPER })).ok)
  await waitUntil(() => symptomsFor(SLEEPER).length === 1, `a wake report for ${SLEEPER}`)
  assert.deepEqual(symptomsFor(SLEEPER), ['no-channel'])
  assert.deepEqual((await held(SLEEPER, 'msg')).map(n => n.text.includes('wake up')), [true], 'the notification waits for it')

  // 7. An observer is notified when its subscription matches, and woken.
  // Addressed by name, as people do; the observer's query matches the address.
  assert.ok((await sendChat(senderWs, { message: 'for the target', to: 'notify-target' })).ok)
  await waitUntil(() => symptomsFor(OBSERVER).length === 1, `a wake report for the observer ${OBSERVER}`)
  assert.deepEqual((await held(OBSERVER, 'msg')).map(n => n.text.includes('for the target')), [true])
  assert.deepEqual(symptomsFor(TARGET), ['no-channel'], 'the addressed agent too')

  // 8. Directed: an addressed agent with no matching subscription is not
  // notified (and so not woken); neither is a dead one.
  assert.ok((await sendChat(senderWs, { message: 'nobody listening', to: UNSUBSCRIBED })).ok)
  assert.ok((await sendChat(senderWs, { message: 'to the dead', to: DEAD })).ok)
  await sleep(1500)
  assert.deepEqual(await held(UNSUBSCRIBED, 'msg'), [])
  assert.deepEqual(await held(DEAD, 'msg'), [])
  assert.deepEqual([...symptomsFor(UNSUBSCRIBED), ...symptomsFor(DEAD)], [])

  // 9. A batch subscription: two messages, one notification after the window.
  assert.ok((await sendChat(senderWs, { message: 'batched one', to: BATCHED })).ok)
  assert.ok((await sendChat(senderWs, { message: 'batched two', to: BATCHED })).ok)
  await sleep(500)
  assert.deepEqual(symptomsFor(BATCHED), [], 'nothing before the window closes')
  await waitUntil(() => symptomsFor(BATCHED).length === 1, `one batched wake report for ${BATCHED}`, 15_000)
  const batched = await held(BATCHED, 'msg')
  assert.equal(batched.length, 1)
  assert.equal(batched[0].unread, 2)

  // 10. A notice the harness refuses is handed back and comes again.
  assert.ok((await sendChat(senderWs, { message: 'refused once', to: OTHER })).ok)
  const otherSeen = []
  let refusals = 0
  const other = createBrokerInbox({
    url: natsUrl, agentId: OTHER, bindRetryMs: 200, redeliverAfterFailureMs: 300,
    surface: async payload => {
      if (refusals === 0) { refusals++; return false }
      otherSeen.push(payload.text)
      return true
    },
  })
  inboxes.push(other)
  await other.start()
  await waitUntil(() => otherSeen.some(text => text.includes('refused once')), 'the refused notice to come again')
  assert.equal(refusals, 1)
  await other.stop()

  // 11. A consumer that dies holding a notice without acknowledging it: the
  // broker delivers it again after its ack wait (30s) to the next one.
  assert.ok((await sendChat(senderWs, { message: 'held by a crash', to: OTHER })).ok)
  let taken = false
  const dying = createBrokerInbox({ url: natsUrl, agentId: OTHER, bindRetryMs: 200, surface: () => { taken = true; return new Promise(() => {}) } })
  await dying.start()
  await waitUntil(() => taken, 'the first consumer to take the notice')
  await dying.stop()
  const afterCrash = []
  const recovered = createBrokerInbox({ url: natsUrl, agentId: OTHER, bindRetryMs: 200, surface: async payload => { afterCrash.push(payload.text); return true } })
  inboxes.push(recovered)
  await recovered.start()
  await waitUntil(() => afterCrash.some(text => text.includes('held by a crash')), 'redelivery after the crash', 45_000)
  assert.equal(afterCrash.length, 1)
})
