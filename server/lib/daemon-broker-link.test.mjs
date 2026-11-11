// The daemon <-> server link over a real nats-server running the shipped
// config/examples/nats-server.conf: the server side (daemon-broker-link) and
// the daemon side (daemon/broker-transport) against each other.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'

import { brokerHealthState, createDaemonConnection, startDaemonBrokerLink } from './daemon-broker-link.mjs'
import { createDaemonBrokerTransport } from '../../daemon/broker-transport.mjs'
import { daemonRoute } from '../../daemon/delivery-policy.mjs'
import { downSubject, upSubject } from '../../shared/fleet-daemon-subjects.mjs'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const HAVE_NATS = spawnSync(NATS_SERVER, ['--version']).status === 0
const NEED_NATS = { skip: !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)` }
const CONFIG = { maxBytes: 8 * 1024 * 1024, maxAge: '2h', duplicateWindow: '2m', ackWait: '30s' }
const quiet = { log() {}, info() {}, warn() {}, error() {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function freePort() {
  const srv = createServer()
  await new Promise(done => srv.listen(0, '127.0.0.1', done))
  const { port } = srv.address()
  await new Promise(done => srv.close(done))
  return port
}

async function waitUntil(check, what, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${typeof what === 'function' ? what() : what}`)
    await sleep(25)
  }
}

async function startBroker(t) {
  // A WebSocket client still connecting holds no reference on the event loop,
  // and nothing else here does; the daemon process has its own timers.
  const keepAlive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(keepAlive))
  const dir = mkdtempSync(join(tmpdir(), 'daemon-link-'))
  const port = await freePort()
  const wsPort = await freePort()
  const password = randomBytes(16).toString('hex')
  const conf = join(dir, 'nats.conf')
  writeFileSync(conf, readFileSync(join(import.meta.dirname, '..', '..', 'config', 'examples', 'nats-server.conf'), 'utf8')
    .replaceAll('@PORT@', String(port)).replaceAll('@WEBSOCKET_PORT@', String(wsPort)).replaceAll('@STORE_DIR@', join(dir, 'js')).replaceAll('@SERVER_PASSWORD@', password))
  const proc = spawn(NATS_SERVER, ['-c', conf], { env: { ...process.env, TLDA_BROKER_PASSWORD: password }, stdio: ['ignore', 'ignore', 'pipe'] })
  let natsOutput = ''
  proc.stderr.on('data', chunk => { natsOutput += chunk })
  const url = `nats://127.0.0.1:${port}`
  for (let i = 0; ; i++) {
    try { const nc = await connect({ servers: url, user: 'tlda-server', pass: password }); await nc.close(); break }
    catch (error) { if (i > 50) throw new Error(`nats-server did not come up on ${url} (exit ${proc.exitCode}): ${natsOutput.slice(-1500)}`); await sleep(100) }
  }
  t.after(() => { proc.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }) })
  return { dir, url, password, serverUrl: `http://127.0.0.1:${wsPort}` }
}

// The server end, recording what its handler is given.
async function startServerSide(t, broker, { handle, heartbeatTimeoutMs = 45_000, config = CONFIG, retryDelaysMs } = {}) {
  const nc = await connect({ servers: broker.url, user: 'tlda-server', pass: broker.password })
  const handled = []
  const gone = []
  const link = await startDaemonBrokerLink({
    nc, js: jetstream(nc), jsm: await jetstreamManager(nc),
    handle: async (connection, msg) => { if (handle) await handle(connection, msg); handled.push({ daemonKey: connection._daemonKey, machineId: connection._machineId, msg }) },
    onGone: (connection, reason) => gone.push({ daemonKey: connection._daemonKey, reason }),
    config, log: quiet, heartbeatTimeoutMs, ...(retryDelaysMs ? { retryDelaysMs } : {}),
  })
  t.after(async () => { link.stop(); await nc.close() })
  return { link, handled, gone, nc }
}

function daemonSide(broker, { file, onFrame = () => {}, heartbeatIntervalMs = 15_000 } = {}) {
  return createDaemonBrokerTransport({
    serverUrl: broker.serverUrl, token: null, daemonKey: 'mini:testing',
    bufferFile: file || join(broker.dir, 'buffer.sqlite'), onFrame, log: quiet, heartbeatIntervalMs,
  })
}

test('routes: records durable, verdict states keyed by agent, the rest live', () => {
  assert.deepEqual(daemonRoute({ type: 'activity-event' }), { kind: 'durable', cls: 'other' })
  assert.deepEqual(daemonRoute({ type: 'terminal-chat' }), { kind: 'durable', cls: 'chat' })
  assert.deepEqual(daemonRoute({ type: 'rpc-reply', id: 'x' }), { kind: 'durable', cls: 'control' })
  assert.deepEqual(daemonRoute({ type: 'never-joined' }), { kind: 'durable', cls: 'other' })
  assert.deepEqual(daemonRoute({ type: 'process-liveness', agent_id: 'fleet:a' }), { kind: 'state', key: 'fleet:a' })
  assert.deepEqual(daemonRoute({ type: 'heartbeat', agent: 'fleet:a' }), { kind: 'state', key: 'fleet:a' })
  assert.deepEqual(daemonRoute({ type: 'daemon-hello' }), { kind: 'live' })
  assert.deepEqual(daemonRoute({ type: 'source-proposal-admit', id: 'r1' }), { kind: 'live' })
  assert.deepEqual(daemonRoute({ type: 'terminal-data' }), { kind: 'live' })
})

// The daemon's handler for one frame can wait on a later one: reconciling a
// source head submits a proposal and waits for its reply, which arrives on the
// same subscription. Frames are dispatched as they arrive, as the WebSocket
// delivered them, not one handler at a time.
test('a frame handler waiting on a later frame does not hold that frame back', NEED_NATS, async t => {
  const broker = await startBroker(t)
  const nc = await connect({ servers: broker.url, user: 'tlda-server', pass: broker.password })
  t.after(() => nc.close())
  const seen = []
  let release
  const replied = new Promise(resolve => { release = resolve })
  const daemon = daemonSide(broker, {
    onFrame: async msg => {
      seen.push(msg.type)
      if (msg.type === 'rpc-reply') release()
      if (msg.type === 'source-head-changed') {
        seen.push(await Promise.race([replied.then(() => 'head-settled'), sleep(3000).then(() => 'head-gave-up')]))
      }
    },
  })
  t.after(() => daemon.close())
  await daemon.start()
  // Until the daemon's subscription is in place on the broker, frames go nowhere.
  await waitUntil(() => { nc.publish(downSubject('mini:testing'), JSON.stringify({ type: 'ping' })); return seen.includes('ping') }, 'the daemon to hear a frame')
  nc.publish(downSubject('mini:testing'), JSON.stringify({ type: 'source-head-changed' }))
  nc.publish(downSubject('mini:testing'), JSON.stringify({ type: 'rpc-reply', id: 'admit-1' }))
  await waitUntil(() => seen.includes('head-settled') || seen.includes('head-gave-up'), () => `the head handler to finish (seen ${JSON.stringify(seen)})`, 8000)
  assert.ok(seen.includes('head-settled'), `the reply was held behind the handler waiting for it: ${JSON.stringify(seen)}`)
})

// Every daemon on an address shares the connection; the boot each hello and
// heartbeat names says which of them is alive. An owner silent past the
// heartbeat timeout no longer holds the address.
test('a connection knows which boots it has heard, and for how long', () => {
  let time = 1_000_000
  const connection = createDaemonConnection('mini:testing', () => {}, { now: () => time, heartbeatTimeoutMs: 45_000 })
  assert.equal(connection.heardBoot(1000), false)
  connection._heardFrom(1000)
  connection._heardFrom(undefined)
  time += 45_000
  assert.equal(connection.heardBoot(1000), true)
  assert.equal(connection.heardBoot('1000'), true, 'boots compare as text, as they arrive in JSON')
  assert.equal(connection.heardBoot(2000), false)
  time += 1
  assert.equal(connection.heardBoot(1000), false)
})

test('a broker that refuses a connected daemon\'s records is not up, and says whose, since when and why', () => {
  // 2026-11-10 06:24-08:11 UTC the broker refused every daemon record ("lmb
  // missing") while /api/health read "up", because health asked only whether
  // the server was connected. The daemon's heartbeat now says it is refused.
  const connection = createDaemonConnection('mini:testing', () => {})
  connection.readyState = 1
  const connections = new Map([['mini:testing', connection]])
  let nowMs = Date.parse('2026-11-10T06:24:10Z')
  const health = () => brokerHealthState({ configured: true, connected: true, linked: true, connections, nowMs })
  connection._heardHeartbeat({ type: 'daemon-heartbeat' })
  assert.deepEqual(health(), { broker: 'up' })
  connection._heardHeartbeat({ type: 'daemon-heartbeat', publish_failing_since: '2026-11-10T06:24:06.359Z', publish_error: 'lmb missing', held: 18 })
  // Seconds of failure are a slow broker under load, not a refusal.
  assert.deepEqual(health(), { broker: 'up' })
  nowMs = Date.parse('2026-11-10T06:25:07Z')
  assert.deepEqual(health(), {
    broker: 'refusing',
    brokerRefusals: [{ daemon: 'mini:testing', since: '2026-11-10T06:24:06.359Z', error: 'lmb missing', held: 18 }],
  })
  // A daemon that is gone says nothing about the broker now.
  connection.readyState = 3
  assert.deepEqual(health(), { broker: 'up' })
  connection.readyState = 1
  connection._heardHeartbeat({ type: 'daemon-heartbeat' })
  assert.deepEqual(health(), { broker: 'up' })
  assert.deepEqual(brokerHealthState({ configured: false, connections }), { broker: 'off' })
  assert.deepEqual(brokerHealthState({ configured: true, connected: false, linked: true, connections }), { broker: 'connecting' })
})

// UP keeps a record until the server has handled it, and no longer: capacity
// is what is waiting, not what has passed through.
test('handled records leave UP, so a full stream takes new records once the server catches up', NEED_NATS, async t => {
  const broker = await startBroker(t)
  let open = false
  const server = await startServerSide(t, broker, {
    config: { ...CONFIG, maxBytes: 4096 },
    handle: async () => { while (!open) await sleep(20) },
  })
  const nc = await connect({ servers: broker.url, user: 'tlda-server', pass: broker.password })
  t.after(() => nc.close())
  const js = jetstream(nc)
  const record = n => js.publish(upSubject('mini:testing', 'other'), JSON.stringify({ type: 'activity-event', operation_id: `fill-${n}`, n, pad: 'x'.repeat(400) }), { msgID: `fill-${n}` })
  let stored = 0
  for (; stored < 100; stored++) {
    try { await record(stored) } catch { break }
  }
  assert.ok(stored > 0 && stored < 100, `the 4 KiB stream filled (stored ${stored})`)
  await assert.rejects(record(1000), 'full: refused, not dropped')

  open = true
  await waitUntil(() => server.handled.filter(h => h.msg.type === 'activity-event').length >= stored, () => `the server to handle ${stored} records (handled ${server.handled.length})`)
  const jsm = await jetstreamManager(nc)
  await waitUntil(async () => (await jsm.streams.info('UP')).state.messages === 0, 'handled records to leave UP')
  await record(1001)
  await waitUntil(() => server.handled.some(h => h.msg.n === 1001), 'the record after the server caught up')
})

// The daemon keeps many publishes in flight. With UP nearly full and the server
// freeing space as it handles records, the broker refuses one row and has room
// again for the next a moment later; with another machine's daemon publishing
// to UP at the same time, the stream's last record is not always the daemon's.
// Neither may store a record ahead of an earlier one.
test('a backlog published into a stream that keeps filling and freeing arrives in buffer order, once each', NEED_NATS, async t => {
  const broker = await startBroker(t)
  const server = await startServerSide(t, broker, {
    config: { ...CONFIG, maxBytes: 8 * 1024 },
    handle: () => sleep(2),
  })
  const daemon = daemonSide(broker)
  t.after(() => daemon.close())
  const total = 300
  for (let n = 0; n < total; n++) daemon.send({ type: 'activity-event', n, pad: 'x'.repeat(300) })
  const nc = await connect({ servers: broker.url, user: 'tlda-server', pass: broker.password })
  t.after(() => nc.close())
  const js = jetstream(nc)
  let other = 0
  let stop = false
  const otherDaemon = (async () => {
    while (!stop) {
      await js.publish(upSubject('imac:testing', 'other'), JSON.stringify({ type: 'activity-event', n: other }), { msgID: `imac-${other}` }).then(() => other++, () => {})
      await sleep(5)
    }
  })()
  t.after(async () => { stop = true; await otherDaemon })
  await daemon.start()
  const mine = () => server.handled.filter(h => h.daemonKey === 'mini:testing' && h.msg.type === 'activity-event').map(h => h.msg.n)
  await waitUntil(() => mine().length >= total && daemon.bufferDepth() === 0, () => `all ${total} records handled (handled ${mine().length}, buffered ${daemon.bufferDepth()})`, 60_000)
  stop = true
  await otherDaemon
  assert.ok(other > 0, 'the other daemon published alongside')
  assert.deepEqual(mine(), [...Array(total).keys()])
})

// A record the server cannot handle is not lost when it gives up: UP is a work
// queue, so the record is kept in UP_FAILED, with its error, before it leaves.
test('a record the server gives up on is kept, with its error, and the class moves on', NEED_NATS, async t => {
  const broker = await startBroker(t)
  const server = await startServerSide(t, broker, {
    retryDelaysMs: [50, 50],
    handle: async (_connection, msg) => { if (msg.poison) throw new Error('handler refuses this record') },
  })
  const nc = await connect({ servers: broker.url, user: 'tlda-server', pass: broker.password })
  t.after(() => nc.close())
  const js = jetstream(nc)
  const jsm = await jetstreamManager(nc)
  await js.publish(upSubject('mini:testing', 'other'), JSON.stringify({ type: 'activity-event', operation_id: 'poison-1', poison: true }), { msgID: 'poison-1' })
  await js.publish(upSubject('mini:testing', 'other'), JSON.stringify({ type: 'activity-event', operation_id: 'after-1', n: 1 }), { msgID: 'after-1' })
  await waitUntil(() => server.handled.some(h => h.msg.operation_id === 'after-1'), 'the record after the failing one')
  await waitUntil(async () => (await jsm.streams.info('UP_FAILED').catch(() => null))?.state.messages === 1, 'the failed record kept in UP_FAILED')
  const kept = JSON.parse(new TextDecoder().decode((await jsm.streams.getMessage('UP_FAILED', { seq: 1 })).data))
  assert.equal(kept.record.operation_id, 'poison-1')
  assert.equal(kept.attempts, 3)
  assert.match(kept.error, /handler refuses this record/)
  await waitUntil(async () => (await jsm.streams.info('UP')).state.messages === 0, 'UP to hold nothing once the copy is kept')
})

test('records sent while the daemon is offline survive its restart and arrive in order, once each', NEED_NATS, async t => {
  const broker = await startBroker(t)
  const server = await startServerSide(t, broker)
  const file = join(broker.dir, 'buffer.sqlite')
  // Not started: nothing can be published, so all of it waits on disk.
  const first = daemonSide(broker, { file })
  for (let i = 1; i <= 3; i++) assert.equal(first.send({ type: 'activity-event', operation_id: `op-${i}`, n: i }), true)
  assert.equal(first.send({ type: 'daemon-sync-ok' }), false, 'a live frame is not kept while disconnected')
  assert.equal(first.bufferDepth(), 3)
  await first.close()
  // A new process with the same buffer file.
  const second = daemonSide(broker, { file })
  t.after(() => second.close())
  second.send({ type: 'activity-event', operation_id: 'op-2', n: 2 }) // a resend
  await second.start()
  await waitUntil(() => server.handled.filter(h => h.msg.type === 'activity-event').length >= 3, () => `three records (got ${JSON.stringify(server.handled.map(h => h.msg.n))})`)
  await sleep(500)
  const records = server.handled.filter(h => h.msg.type === 'activity-event')
  assert.deepEqual(records.map(h => h.msg.n), [1, 2, 3], 'in order, the resend stored once')
  assert.deepEqual([...new Set(records.map(h => h.daemonKey))], ['mini:testing'])
  assert.equal(records[0].machineId, 'mini', 'identity comes from the subject')
  assert.equal(second.bufferDepth(), 0)
})

test('state keeps only the newest per agent and type', NEED_NATS, async t => {
  const broker = await startBroker(t)
  // The streams exist (a server has run), and the server is down while the
  // daemon reports.
  const earlier = await startServerSide(t, broker)
  earlier.link.stop()
  await earlier.nc.close()
  const daemon = daemonSide(broker)
  t.after(() => daemon.close())
  await daemon.start()
  for (let i = 1; i <= 5; i++) daemon.send({ type: 'process-liveness', agent_id: 'fleet:a', alive: i % 2 === 1, n: i })
  daemon.send({ type: 'process-liveness', agent_id: 'fleet:b', alive: true, n: 9 })
  await daemon.flush()
  // The server comes up afterwards and reads what is kept.
  const server = await startServerSide(t, broker)
  await waitUntil(() => server.handled.length >= 2, 'two states')
  await sleep(500)
  assert.deepEqual(server.handled.map(h => [h.msg.agent_id, h.msg.n]).sort(), [['fleet:a', 5], ['fleet:b', 9]])
})

test('live frames both ways, and a handler that fails is retried', NEED_NATS, async t => {
  const broker = await startBroker(t)
  let failures = 0
  const server = await startServerSide(t, broker, {
    handle: async (connection, msg) => {
      if (msg.type === 'daemon-hello') connection.send({ type: 'daemon-welcome', to: connection._daemonKey })
      if (msg.type === 'agent-route' && failures === 0) { failures++; throw new Error('database busy') }
    },
  })
  const frames = []
  const daemon = daemonSide(broker, { onFrame: msg => frames.push(msg) })
  t.after(() => daemon.close())
  await daemon.start()
  daemon.send({ type: 'daemon-hello', machine_id: 'mini', env_name: 'testing' })
  await waitUntil(() => frames.some(f => f.type === 'daemon-welcome'), 'the welcome frame')
  assert.equal(frames.find(f => f.type === 'daemon-welcome').to, 'mini:testing')
  daemon.send({ type: 'agent-route', operation_id: 'route-1', agent_id: 'fleet:a' })
  await waitUntil(() => server.handled.some(h => h.msg.type === 'agent-route'), 'the retried record', 10_000)
  assert.equal(failures, 1)
  assert.equal(server.handled.filter(h => h.msg.type === 'agent-route').length, 1)
})

test('a daemon that says goodbye, or stops being heard, is gone', NEED_NATS, async t => {
  const broker = await startBroker(t)
  const server = await startServerSide(t, broker, { heartbeatTimeoutMs: 1500 })
  const polite = daemonSide(broker, { heartbeatIntervalMs: 200 })
  await polite.start()
  polite.send({ type: 'daemon-hello' })
  await waitUntil(() => server.link.connections.get('mini:testing')?.readyState === 1, 'the daemon to be heard')
  await polite.close()
  await waitUntil(() => server.gone.some(g => g.reason === 'daemon-bye'), 'goodbye')

  const silent = daemonSide(broker, { file: join(broker.dir, 'silent.sqlite'), heartbeatIntervalMs: 60_000 })
  t.after(() => silent.close())
  await silent.start()
  silent.send({ type: 'daemon-hello' })
  await waitUntil(() => server.link.connections.get('mini:testing')?.readyState === 1, 'the second daemon to be heard')
  await waitUntil(() => server.gone.some(g => g.reason === 'heartbeat-timeout'), 'the heartbeat timeout', 10_000)
})

test('a client cannot publish onto a daemon\'s down subject', NEED_NATS, async t => {
  const broker = await startBroker(t)
  const { wsconnect } = await import('@nats-io/nats-core')
  const nc = await wsconnect({ servers: broker.serverUrl.replace(/^http/, 'ws') })
  t.after(() => nc.close())
  const errors = []
  void (async () => { for await (const s of nc.status()) if (s.type === 'error') errors.push(String(s.error?.message || s.error)) })()
  nc.publish('daemon-down.mini:testing', JSON.stringify({ type: 'rpc', op: 'kill-session' }))
  await nc.flush()
  await waitUntil(() => errors.some(e => /permissions violation/i.test(e)), () => `a permissions violation (got ${JSON.stringify(errors)})`)
})
