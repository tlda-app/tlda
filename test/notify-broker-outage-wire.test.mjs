// A notification sent while the broker is down, end to end: a real
// nats-server running the shipped config, the real tlda server, and a daemon
// on the real daemon transport.
//
// `notified` means the broker took the notification. While the broker is down
// the server says so (/api/health) and records the message as accepted, holds
// the notification, and sends it once the broker is back -- and a sleeping
// recipient is then woken through its daemon, as on any other notification.
import '../server/lib/test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import Database from 'better-sqlite3'
import WebSocket from 'ws'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const HAVE_NATS = spawnSync(NATS_SERVER, ['--version']).status === 0

const SENDER = 'fleet:outage-sender'
const SLEEPER = 'fleet:outage-sleeper'
const ENV_NAME = 'notify-outage-wire-test'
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
async function waitUntil(check, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${typeof what === 'function' ? what() : what}`)
    await sleep(100)
  }
}

const root = mkdtempSync(join(tmpdir(), 'tlda-notify-outage-'))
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
  'tokenGating: true', 'tokensFromEnvironmentOnly: true', 'broker:',
  `  url: nats://127.0.0.1:${natsPort}`, '  user: tlda-server', '  passwordEnv: TLDA_BROKER_PASSWORD',
  `  clientWebsocketUrl: ws://127.0.0.1:${wsPort}`, '  maxBytes: 8388608', '  maxAge: 2h', '  duplicateWindow: 2m', '  ackWait: 30s', '',
].join('\n'))
const natsConf = join(root, 'nats-server.conf')
writeFileSync(natsConf, readFileSync(join(import.meta.dirname, '..', 'config', 'examples', 'nats-server.conf'), 'utf8')
  .replaceAll('@PORT@', String(natsPort)).replaceAll('@WEBSOCKET_PORT@', String(wsPort))
  .replaceAll('@STORE_DIR@', join(root, 'jetstream')).replaceAll('@SERVER_PASSWORD@', BROKER_PASSWORD))
const dbPath = join(root, 'fleet.sqlite')
Object.assign(process.env, { TLDA_CONFIG_DIR: configDir, TLDA_ENV: ENV_NAME })
const { FleetStore } = await import('../server/lib/fleet-store.mjs')
{
  const seed = new FleetStore(dbPath, { taskDoc: false })
  const stamp = new Date().toISOString()
  for (const id of [SENDER, SLEEPER]) await seed.upsertAgent({ id, friendly_name: id.slice(6), labels: [id.slice(6)], registered_at: stamp, last_seen: stamp, dead: false, human: false })
  seed.ensureSubscription({ owner: SLEEPER, query: 'to:me', notificationPolicy: 'immediate' })
  seed.setAgentDaemonRoute(SLEEPER, 'mini:testing')
  seed.close()
}
const { openBrokerDaemon } = await import('../server/lib/test-support/broker-daemon.mjs')

// The sleeper's newest notice, read from the stream by subject rather than
// through its consumer: a pull on the consumer is a waiting reader, which is
// exactly what the server checks before telling the daemon nobody is reading.
// From a child process: @nats-io/transport-node replaces the client's
// process-wide transport factory, and the daemon here reconnects through the
// WebSocket one.
const SUBJECTS_URL = pathToFileURL(join(import.meta.dirname, '..', 'shared', 'fleet-notify-subjects.mjs')).href
function sleeperNotices() {
  const script = `
    import { connect } from '@nats-io/transport-node'
    import { jetstreamManager } from '@nats-io/jetstream'
    import { NOTIFY_STREAM, notifySubject } from '${SUBJECTS_URL}'
    const nc = await connect({ servers: 'nats://127.0.0.1:${natsPort}', user: 'tlda-server', pass: process.env.TLDA_BROKER_PASSWORD })
    const jsm = await jetstreamManager(nc)
    const stored = await jsm.streams.getMessage(NOTIFY_STREAM.msg, { last_by_subj: notifySubject(${JSON.stringify(SLEEPER)}, 'msg') }).catch(() => null)
    await nc.close()
    process.stdout.write(JSON.stringify(stored ? [stored.json()] : []))`
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, TLDA_BROKER_PASSWORD: BROKER_PASSWORD }, encoding: 'utf8' })
  if (run.status !== 0) return []
  return JSON.parse(run.stdout || '[]')
}

function sendChat(ws, payload) {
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
    ws.send(JSON.stringify({ type: 'chat', id, _tempId: randomUUID(), from: SENDER, ...payload }))
  })
}

test('a notification sent while the broker is down is held, recorded as accepted, and sent when it is back', { skip: !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)` }, async t => {
  const output = { tlda: '' }
  const startNats = () => spawn(NATS_SERVER, ['-c', natsConf], { env: { ...process.env, TLDA_BROKER_PASSWORD: BROKER_PASSWORD }, stdio: 'ignore' })
  let nats = startNats()
  const tlda = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..'),
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(tldaPort), PROJECTS_DIR: join(root, 'projects'), TLDA_FLEET_DB: dbPath,
      TLDA_CONFIG_DIR: configDir, TLDA_ENV: ENV_NAME, TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      TLDA_TOKEN_RW: TOKEN, TLDA_BROKER_PASSWORD: BROKER_PASSWORD,
      TLDA_TLS_CERT: join(root, 'no-cert.pem'), TLDA_TLS_KEY: join(root, 'no-key.pem'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  tlda.stdout.on('data', chunk => { output.tlda += chunk })
  tlda.stderr.on('data', chunk => { output.tlda += chunk })
  let senderWs, daemon
  t.after(async () => {
    senderWs?.close()
    await daemon?.close().catch(() => {})
    tlda.kill('SIGKILL')
    nats.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  })
  const health = () => fetch(`http://127.0.0.1:${tldaPort}/api/health`, { headers: { authorization: `Bearer ${TOKEN}` } }).then(r => r.json())
  const storedDelivery = eventId => {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true })
    try {
      return JSON.parse(db.prepare('SELECT metadata FROM events WHERE id = ?').get(eventId).metadata).recipient_delivery.find(entry => entry.recipient === SLEEPER)
    } finally {
      db.close()
    }
  }

  await waitUntil(() => output.tlda.includes('[broker] daemon link started'), () => `the server's broker link (output: ${output.tlda.slice(-2000)})`, 90_000)
  const rpcs = []
  daemon = await openBrokerDaemon({ brokerHttpUrl: `http://127.0.0.1:${tldaPort}`, token: TOKEN, dir: root, rpcs, reply: () => ({ ok: true, acted: false }) })
  assert.equal((await health()).broker, 'up')
  senderWs = new WebSocket(`ws://127.0.0.1:${tldaPort}/ws/fleet?token=${TOKEN}`)
  await new Promise((resolve, reject) => { senderWs.once('open', resolve); senderWs.once('error', reject) })

  // The broker goes away; health says so.
  nats.kill('SIGKILL')
  await waitUntil(async () => (await health()).broker !== 'up', async () => `health to stop saying the broker is up (health: ${JSON.stringify(await health())})`)

  // Mail to an agent nobody is reading: accepted, not notified.
  const sent = await sendChat(senderWs, { message: 'sent during the outage', to: SLEEPER })
  const receipt = sent.receipts.find(r => r.recipient === SLEEPER)
  assert.equal(receipt.delivery, 'accepted', `receipt: ${JSON.stringify(receipt)}`)
  assert.equal(receipt.wokeRecipient, 'no')
  assert.match(receipt.reason, /^notification held since .*: the broker did not take it .*\. It is sent again when the broker reconnects and every 15 s for up to 6 hours; you are told only if it is given up$/)
  const [eventId] = sent.event_ids
  assert.equal(storedDelivery(eventId).delivery, 'accepted', 'the stored record agrees')
  const symptomsBefore = rpcs.filter(r => r.op === 'notification-symptom' && r.params.agent_id === SLEEPER).length

  // The broker comes back with its store; the held notification is sent.
  nats = startNats()
  await waitUntil(async () => (await health()).broker === 'up', async () => `health to say the broker is up again (health: ${JSON.stringify(await health())})`)
  const notices = await waitUntil(() => {
    const held = sleeperNotices()
    return held.some(n => n.text.includes('sent during the outage') && n.event_ids.includes(eventId)) && held
  }, () => `the held notification in the sleeper's consumer (holds ${JSON.stringify(sleeperNotices())})`)
  assert.ok(notices.length >= 1)
  await waitUntil(() => storedDelivery(eventId).delivery === 'notified', () => `the stored record to say notified (now ${JSON.stringify(storedDelivery(eventId))})`)
  assert.ok(storedDelivery(eventId).held_since, 'and when it was held from')
  // Sleep is transparent: its daemon hears nobody is reading, after the release.
  await waitUntil(() => rpcs.filter(r => r.op === 'notification-symptom' && r.params.agent_id === SLEEPER).length > symptomsBefore, () => `a wake report for the sleeper after the release (rpcs: ${JSON.stringify(rpcs.map(r => [r.op, r.params.agent_id, r.params.symptom]))}; server: ${output.tlda.split('\n').filter(l => /broker|daemon|symptom|held/i.test(l)).slice(-25).join(' | ')})`, 60_000)
})
