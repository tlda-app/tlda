// The daemon's buffer drains at the broker's round trip, not at one round trip
// per record: a reply to the server must not wait out every record ahead of it
// one ack at a time. A real broker on this machine answers in about a
// millisecond and cannot show that, so the client here answers each publish
// after a fixed delay, as a broker on another machine does.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TimeoutError } from '@nats-io/nats-core'

import { createDaemonBrokerTransport } from './broker-transport.mjs'

const ROUND_TRIP_MS = 50
const quiet = { info() {}, warn() {}, error() {} }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// An iterator that yields nothing until the connection closes.
function idle() {
  let release
  const done = new Promise(resolve => { release = resolve })
  return {
    stop: () => release(),
    [Symbol.asyncIterator]() { return { next: () => done.then(() => ({ done: true })), return: async () => ({ done: true }) } },
  }
}

// Stores as nats-server 2.11 does: a message id already stored is answered as
// a duplicate first, then a publish expecting a last message id other than the
// stream's last is refused (10070), then `refuse` may refuse it (a full stream).
// `interpose` stores another publisher's record after the given one.
function slowBroker({ refuse = () => false, interpose = () => false, failWith = () => null, hold = () => null, flush = async () => {} } = {}) {
  const published = []
  const stored = []
  const subscription = idle()
  const status = idle()
  // Payload bytes published and not yet answered, and the most at any moment.
  const inFlight = { bytes: 0, max: 0 }
  const nc = {
    subscribe: () => subscription,
    status: () => status,
    publish() {},
    flush,
    close: async () => { subscription.stop(); status.stop() },
  }
  const js = {
    publish(subject, payload, options) {
      const record = { subject, n: JSON.parse(payload).n, msgID: options?.msgID, timeout: options?.timeout }
      published.push(record)
      const size = Buffer.byteLength(payload)
      inFlight.bytes += size
      inFlight.max = Math.max(inFlight.max, inFlight.bytes)
      const held = hold(record)
      return (held ? held : sleep(ROUND_TRIP_MS)).finally(() => { inFlight.bytes -= size }).then(() => {
        const stream = subject.split('.')[0]
        const inStream = stored.filter(r => r.subject.split('.')[0] === stream)
        if (inStream.some(r => r.msgID === record.msgID)) return { duplicate: true }
        const expected = options?.expect?.lastMsgID
        if (expected !== undefined && inStream.at(-1)?.msgID !== expected) throw Object.assign(new Error(`wrong last msg ID: ${inStream.at(-1)?.msgID}`), { code: 10070 })
        const failure = failWith(record, published.length)
        if (failure) throw failure
        if (refuse(record, published.length)) throw new Error(`refused ${record.n}`)
        stored.push(record)
        if (interpose(record)) stored.push({ subject: 'up.imac:testing.other', n: 'other', msgID: `other-${record.n}` })
        return { seq: stored.length }
      })
    },
  }
  return { published, stored, inFlight, loadClient: async () => ({ wsconnect: async () => nc, jetstream: () => js, TimeoutError }) }
}

function transport(t, broker) {
  const dir = mkdtempSync(join(tmpdir(), 'broker-pipeline-'))
  const daemon = createDaemonBrokerTransport({
    serverUrl: 'https://tlda.example.org', token: null, daemonKey: 'mini:testing',
    bufferFile: join(dir, 'buffer.sqlite'), onFrame: () => {}, log: quiet, loadClient: broker.loadClient,
    heartbeatIntervalMs: 60_000,
  })
  t.after(async () => { await daemon.close(); rmSync(dir, { recursive: true, force: true }) })
  return daemon
}

test('a backlog drains at the round trip, not one round trip per record, and in order', async t => {
  const broker = slowBroker()
  const daemon = transport(t, broker)
  // Buffered while offline: 40 activity records, then the reply a caller waits on.
  for (let n = 0; n < 40; n++) daemon.send({ type: 'activity-event', n })
  daemon.send({ type: 'rpc-reply', id: 'capture-1', n: 40 })
  const started = Date.now()
  await daemon.start()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  const elapsed = Date.now() - started
  assert.equal(daemon.bufferDepth(), 0)
  // One at a time this is 41 × 50ms ≈ 2s; in flight together it is a few round trips.
  assert.ok(elapsed < 41 * ROUND_TRIP_MS / 4, `drained 41 records in ${elapsed}ms`)
  // The reply goes first; the activity records keep their buffer order.
  assert.deepEqual(broker.stored.map(r => r.n), [40, ...Array(40).keys()], 'reply first, the rest in buffer order')
  assert.equal(broker.stored[0].subject, 'up.mini:testing.control')
})

test('a refused publish stores nothing after it: the later rows wait and are stored after it, in order', async t => {
  let refusedOnce = false
  // The broker refuses record 5 once (UP full) and has room again for 6.
  const broker = slowBroker({ refuse: record => { if (record.n === 5 && !refusedOnce) { refusedOnce = true; return true } return false } })
  const daemon = transport(t, broker)
  for (let n = 0; n < 10; n++) daemon.send({ type: 'activity-event', n })
  await daemon.start()
  const started = Date.now()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  assert.equal(daemon.bufferDepth(), 0, 'the retry delivers the rest')
  assert.ok(refusedOnce)
  assert.deepEqual(broker.stored.map(r => r.n), [...Array(10).keys()], 'stored in buffer order, once each')
  const ids = new Map()
  for (const record of broker.published) {
    if (!ids.has(record.n)) ids.set(record.n, record.msgID)
    assert.equal(record.msgID, ids.get(record.n), `record ${record.n} is republished under the id it was first sent with`)
  }
  assert.equal(new Set(ids.values()).size, 10, 'ids are distinct per record')
  for (let n = 0; n < 5; n++) assert.equal(broker.published.filter(r => r.n === n).length, 1, `record ${n} sent once`)
})

test('a record another publisher stores between two rows costs a window, not order or a retry delay', async t => {
  const broker = slowBroker({ interpose: record => record.n === 3 })
  const daemon = transport(t, broker)
  for (let n = 0; n < 10; n++) daemon.send({ type: 'activity-event', n })
  const started = Date.now()
  await daemon.start()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  const elapsed = Date.now() - started
  assert.equal(daemon.bufferDepth(), 0)
  assert.deepEqual(broker.stored.map(r => r.n), [0, 1, 2, 3, 'other', 4, 5, 6, 7, 8, 9])
  // Two windows' round trips, not the 1s a failed publish waits before retrying.
  assert.ok(elapsed < 500, `drained in ${elapsed}ms`)
})

test('a window stops where the stream changes, and the next one starts unconditioned', async t => {
  const broker = slowBroker()
  const daemon = transport(t, broker)
  daemon.send({ type: 'activity-event', n: 0 })
  daemon.send({ type: 'activity-event', n: 1 })
  daemon.send({ type: 'process-liveness', agent_id: 'fleet:a', n: 2 })
  daemon.send({ type: 'activity-event', n: 3 })
  const started = Date.now()
  await daemon.start()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  assert.equal(daemon.bufferDepth(), 0)
  assert.deepEqual(broker.stored.map(r => r.n), [0, 1, 2, 3])
  assert.ok(broker.published.every(r => broker.published.filter(p => p.n === r.n).length === 1), 'nothing refused or sent twice')
})

test('an acknowledgement that times out is retried at once, not after a backoff', async t => {
  // A timeout says the round trip was slow, not that the broker refused.
  // Backing off 1s, 2s, 4s while records keep arriving is what turned four
  // slow acknowledgements into 2,150 held records on mini:testing,
  // 2026-10-30. The error is told apart by the client's own exported class,
  // not by the wording of its message, so this throws the real one.
  let timedOut = false
  const broker = slowBroker({
    failWith: record => {
      if (record.n !== 0 || timedOut) return null
      timedOut = true
      return new TimeoutError()
    },
  })
  const daemon = transport(t, broker)
  for (let n = 0; n < 6; n++) daemon.send({ type: 'activity-event', n })
  await daemon.start()
  const started = Date.now()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  const elapsed = Date.now() - started
  assert.equal(daemon.bufferDepth(), 0, 'the retry delivers everything')
  assert.ok(timedOut, 'the broker did time one acknowledgement out')
  assert.deepEqual(broker.stored.map(r => r.n), [...Array(6).keys()], 'stored in buffer order, once each')
  assert.ok(elapsed < 1000, `drained in ${elapsed}ms; the old backoff waited 1000ms before even retrying`)
})

test('the flush drops the state records a newer one has replaced, and keeps every event', async t => {
  // Measured on mini:testing, 2026-10-30: 1,547 of 2,826 waiting records were
  // copies the broker discards on arrival, one subject holding 161, while
  // replies to the server waited behind them.
  const broker = slowBroker()
  const daemon = transport(t, broker)
  for (let n = 0; n < 5; n++) daemon.send({ type: 'process-liveness', agent_id: 'fleet:a', n })
  for (let n = 5; n < 8; n++) daemon.send({ type: 'process-liveness', agent_id: 'fleet:b', n })
  daemon.send({ type: 'activity-event', n: 8 })
  daemon.send({ type: 'activity-event', n: 9 })
  assert.equal(daemon.bufferDepth(), 10, 'nothing is deleted on the write path')

  await daemon.start()
  const started = Date.now()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  assert.equal(daemon.bufferDepth(), 0)
  assert.deepEqual(broker.stored.map(r => r.n).sort((a, b) => a - b), [4, 7, 8, 9],
    'the newest per state subject and both events')
})

test('a window that failed early, retried, and superseded meanwhile loses no distinct record', async t => {
  // pic-route-reviewer's reproduction of the two defects in the withdrawn
  // attempt (10005652, 10006427): an acknowledgement times out, later
  // publishes of that window stay in flight, a retry window republishes the
  // same rows, and a state record supersedes one of them in the middle. Both
  // earlier versions deleted a row whose publish was in flight; this one
  // deletes nothing on the write path, so the case has nowhere to go wrong.
  let release
  let failures = 0
  const held = new Promise(resolve => { release = resolve })
  const broker = slowBroker({
    failWith: record => (record.n === 0 && failures < 2 ? (failures += 1, new TimeoutError()) : null),
    hold: record => (record.n === 0 ? null : held.then(() => sleep(1))),
  })
  const daemon = transport(t, broker)
  daemon.send({ type: 'process-liveness', agent_id: 'fleet:a', n: 0 })
  daemon.send({ type: 'process-liveness', agent_id: 'fleet:b', n: 1 })
  daemon.send({ type: 'activity-event', n: 2 })
  await daemon.start()
  const started = Date.now()
  while (broker.published.filter(r => r.n === 0).length < 2 && Date.now() - started < 5_000) await sleep(5)
  await sleep(30)

  daemon.send({ type: 'process-liveness', agent_id: 'fleet:b', n: 3 })
  release()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  assert.equal(daemon.bufferDepth(), 0, 'everything drains')
  assert.ok(broker.stored.some(r => r.n === 2), 'the event survived every collapse')
  const fleetB = broker.stored.filter(r => r.subject.includes('fleet:b')).map(r => r.n)
  assert.ok(fleetB.includes(3), `the newest fleet:b state reached the broker, saw ${JSON.stringify(fleetB)}`)
})

test('the collapse is restricted to state records', async t => {
  // Without the restriction, two events on one durable subject would look
  // like replaceable copies of each other and one would be deleted unsent.
  const broker = slowBroker()
  const daemon = transport(t, broker)
  for (let n = 0; n < 4; n++) daemon.send({ type: 'activity-event', n })
  await daemon.start()
  const started = Date.now()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  assert.deepEqual(broker.stored.map(r => r.n), [0, 1, 2, 3], 'every event is delivered, in order')
})

test('duplicate disconnect and reconnect status events from failed dial attempts fire callbacks once per transition', async t => {
  // @nats-io/nats-core's prepare() attaches a dialLoop().then(dispatch 'reconnect')
  // listener on every failed dial attempt, so N failed dial attempts during a server
  // restart emit N 'disconnect' events while down followed by N 'reconnect' events
  // when the connection succeeds. Only the real state transitions may fire callbacks.
  const statusQueue = []
  let pushStatus
  const statusIter = {
    stop: () => pushStatus?.({ done: true }),
    [Symbol.asyncIterator]() {
      return {
        next: () => {
          if (statusQueue.length) return Promise.resolve({ value: statusQueue.shift(), done: false })
          return new Promise(resolve => { pushStatus = resolve })
        },
        return: async () => ({ done: true }),
      }
    },
  }
  const emitStatus = s => {
    if (pushStatus) {
      const r = pushStatus
      pushStatus = null
      r({ value: s, done: false })
    } else {
      statusQueue.push(s)
    }
  }
  const subscription = idle()
  const nc = {
    subscribe: () => subscription,
    status: () => statusIter,
    publish() {},
    flush: async () => {},
    close: async () => { subscription.stop(); statusIter.stop() },
  }
  const dir = mkdtempSync(join(tmpdir(), 'broker-reconnect-storm-'))
  const events = []
  const daemon = createDaemonBrokerTransport({
    serverUrl: 'https://tlda.example.org',
    token: null,
    daemonKey: 'mini:testing',
    bufferFile: join(dir, 'buffer.sqlite'),
    onFrame: () => {},
    onConnected: ({ reconnect }) => events.push(`connected:${reconnect}`),
    onDisconnected: reason => events.push(`disconnected:${reason}`),
    log: quiet,
    loadClient: async () => ({ wsconnect: async () => nc, jetstream: () => ({ publish: async () => ({ seq: 1 }) }), TimeoutError }),
    heartbeatIntervalMs: 60_000,
  })
  t.after(async () => { await daemon.close(); rmSync(dir, { recursive: true, force: true }) })

  await daemon.start()
  assert.deepEqual(events, ['connected:false'])

  for (let i = 0; i < 10; i++) emitStatus({ type: 'disconnect' })
  await sleep(20)
  assert.deepEqual(events, ['connected:false', 'disconnected:disconnect'])

  for (let i = 0; i < 10; i++) emitStatus({ type: 'reconnect' })
  await sleep(20)
  assert.deepEqual(events, ['connected:false', 'disconnected:disconnect', 'connected:true'])
})

test('a publish that keeps failing is said again while it lasts, with how long and how much is held', async t => {
  const broker = slowBroker({ failWith: () => new Error('jetstream is not enabled') })
  const warnings = []
  const dir = mkdtempSync(join(tmpdir(), 'broker-stall-'))
  const daemon = createDaemonBrokerTransport({
    serverUrl: 'https://tlda.example.org', token: null, daemonKey: 'mini:testing',
    bufferFile: join(dir, 'buffer.sqlite'), onFrame: () => {}, loadClient: broker.loadClient,
    heartbeatIntervalMs: 60_000, stalledReminderMs: 100,
    log: { info() {}, error() {}, warn: line => { if (line.includes('publish failed')) warnings.push(line) } },
  })
  t.after(async () => { await daemon.close(); rmSync(dir, { recursive: true, force: true }) })
  await daemon.start()
  for (let n = 0; n < 12; n++) {
    daemon.send({ type: 'activity-event', n })
    await sleep(60)
  }
  assert.ok(warnings.length >= 3, `expected the same failure to be said again; got ${warnings.length}: ${warnings.join(' | ')}`)
  assert.match(warnings.at(-1), /publish failed for \d+s, \d+ record\(s\) held/)
  assert.equal(daemon.inspect().usable, false)
})

test('while the broker refuses to store, the heartbeat says since when, why, and how much is held', async t => {
  // 2026-11-10 06:24-08:11 UTC: the broker's store for daemon records broke
  // ("lmb missing") and refused every publish for 1 h 47 min. Heartbeats are
  // plain publishes outside that store and kept arriving, so the server -- and
  // its /api/health -- read the broker as up the whole time.
  let failing = true
  const broker = slowBroker({ failWith: () => failing ? new Error('lmb missing') : null })
  const frames = []
  const loadClient = async () => {
    const client = await broker.loadClient()
    const nc = await client.wsconnect()
    nc.publish = (subject, payload) => frames.push(JSON.parse(payload))
    return { ...client, wsconnect: async () => nc }
  }
  const dir = mkdtempSync(join(tmpdir(), 'broker-refusal-'))
  const daemon = createDaemonBrokerTransport({
    serverUrl: 'https://tlda.example.org', token: null, daemonKey: 'mini:testing',
    bufferFile: join(dir, 'buffer.sqlite'), onFrame: () => {}, loadClient, log: quiet,
    heartbeatIntervalMs: 30,
  })
  t.after(async () => { await daemon.close(); rmSync(dir, { recursive: true, force: true }) })
  await daemon.start()
  daemon.send({ type: 'activity-event', n: 1 })
  await sleep(200)
  const refusing = frames.filter(frame => frame.type === 'daemon-heartbeat').at(-1)
  assert.equal(refusing.publish_error, 'lmb missing')
  assert.ok(Date.parse(refusing.publish_failing_since) <= Date.now())
  assert.equal(refusing.held, 1)
  failing = false
  await sleep(1500)
  const recovered = frames.filter(frame => frame.type === 'daemon-heartbeat').at(-1)
  assert.equal(recovered.publish_failing_since, undefined)
  assert.equal(recovered.publish_error, undefined)
})

test('a reply goes ahead of records queued before it, and the rest keep their order', async t => {
  // 2026-11-11 after a deploy, Todd's hibernate orders were carried out within
  // 12 s but their replies waited 36-43 s behind the restart's backlog in this
  // one ordered buffer, so Todd reported each as an unknown outcome. The server
  // handles replies in their own class; behind activity they gain nothing.
  let failing = true
  const broker = slowBroker({ failWith: () => failing ? new Error('jetstream is not enabled') : null })
  const daemon = transport(t, broker)
  await daemon.start()
  for (let n = 1; n <= 5; n++) daemon.send({ type: 'activity-event', n })
  daemon.send({ type: 'rpc-reply', id: 'order-1', n: 'reply' })
  await sleep(300)
  failing = false
  const deadline = Date.now() + 5000
  while (broker.stored.length < 6 && Date.now() < deadline) await sleep(50)
  assert.deepEqual(broker.stored.map(record => record.n), ['reply', 1, 2, 3, 4, 5])
})

// A record of about `kb` kilobytes on the UP stream.
function bulky(n, kb) {
  return { type: 'jsonl-index', n, entries: [{ text: 'x'.repeat(kb * 1024) }] }
}

test('a window carries at most its byte bound, so one window fits the ack timeout on a slow link', async t => {
  // 2026-11-11: the Mini's uplink to the broker measured 45 KB/s, and a window
  // of 32 search-index records of up to 144 KB each timed out on every attempt
  // for hours. Count alone does not bound the time a window takes.
  const broker = slowBroker()
  const daemon = transport(t, broker)
  for (let n = 0; n < 10; n++) daemon.send(bulky(n, 50))
  await daemon.start()
  const started = Date.now()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  assert.equal(daemon.bufferDepth(), 0)
  assert.deepEqual(broker.stored.map(r => r.n), [...Array(10).keys()], 'stored in buffer order, once each')
  assert.ok(broker.inFlight.max <= 128 * 1024, `at most 128 KB in flight; saw ${(broker.inFlight.max / 1024).toFixed(1)} KB`)
  assert.ok(broker.published.every(r => r.timeout === 10_000), 'every publish states the ack timeout')
})

test('a record larger than the byte bound is published alone and is not held forever', async t => {
  const broker = slowBroker()
  const daemon = transport(t, broker)
  daemon.send(bulky(0, 1))
  daemon.send(bulky(1, 200))
  daemon.send(bulky(2, 1))
  await daemon.start()
  const started = Date.now()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  assert.equal(daemon.bufferDepth(), 0)
  assert.deepEqual(broker.stored.map(r => r.n), [0, 1, 2])
  assert.ok(broker.inFlight.max < 202 * 1024, `the large record went alone; saw ${(broker.inFlight.max / 1024).toFixed(1)} KB in flight`)
  // Time for its size at 20 KB/s, beyond the ordinary 10 s.
  assert.equal(broker.published.find(r => r.n === 1).timeout, Math.ceil(Buffer.byteLength(JSON.stringify(bulky(1, 200))) / (20 * 1024) * 1000))
  assert.ok(broker.published.filter(r => r.n !== 1).every(r => r.timeout === 10_000), 'ordinary windows keep the 10 s timeout')
})

test('after an ack times out nothing is republished until the connection has delivered what it holds', async t => {
  // 2026-11-11: each timed-out window was published again 250 ms later, and
  // every record arriving meanwhile started another copy, all into the socket
  // behind the unsent first copy. The heartbeat shares that socket, so the
  // server stopped hearing it and dropped the daemon.
  let drained
  let flushes = 0
  let timedOut = false
  const broker = slowBroker({
    failWith: record => {
      if (record.n !== 0 || timedOut) return null
      timedOut = true
      return new TimeoutError()
    },
    flush: () => { flushes += 1; return new Promise(resolve => { drained = resolve }) },
  })
  const daemon = transport(t, broker)
  for (let n = 0; n < 3; n++) daemon.send({ type: 'activity-event', n })
  await daemon.start()
  const started = Date.now()
  while (!timedOut && Date.now() - started < 5_000) await sleep(5)
  await sleep(100)
  const before = broker.published.length
  for (let n = 3; n < 8; n++) {
    daemon.send({ type: 'activity-event', n })
    await sleep(60)
  }
  assert.equal(flushes, 1, 'the connection was asked to drain once')
  assert.equal(broker.published.length, before, 'nothing was published while it drained, even as records arrived')
  drained()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  assert.equal(daemon.bufferDepth(), 0, 'the retry after the drain delivers everything')
  assert.deepEqual(broker.stored.map(r => r.n), [...Array(8).keys()], 'stored in buffer order, once each')
})

test('the failure line says what the window held and how long it waited', async t => {
  const broker = slowBroker({ failWith: () => new Error('refused for the test') })
  const warnings = []
  const dir = mkdtempSync(join(tmpdir(), 'broker-window-line-'))
  const daemon = createDaemonBrokerTransport({
    serverUrl: 'https://tlda.example.org', token: null, daemonKey: 'mini:testing',
    bufferFile: join(dir, 'buffer.sqlite'), onFrame: () => {}, loadClient: broker.loadClient,
    heartbeatIntervalMs: 60_000,
    log: { info() {}, error() {}, warn: line => { if (line.includes('publish failed')) warnings.push(line) } },
  })
  t.after(async () => { await daemon.close(); rmSync(dir, { recursive: true, force: true }) })
  daemon.send(bulky(0, 2))
  daemon.send(bulky(1, 40))
  daemon.send(bulky(2, 3))
  await daemon.start()
  const started = Date.now()
  while (!warnings.length && Date.now() - started < 5_000) await sleep(5)
  assert.match(warnings[0], /3 record\(s\) held; window 3 record\(s\), 45\.\d KB, largest 40\.\d KB on up\.mini:testing\.other \(jsonl-index\); \d+\.\ds elapsed of a 10\.0s ack timeout; retrying in 1000ms: refused for the test/)
})
