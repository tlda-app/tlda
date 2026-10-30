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
function slowBroker({ refuse = () => false, interpose = () => false, failWith = () => null } = {}) {
  const published = []
  const stored = []
  const subscription = idle()
  const status = idle()
  const nc = {
    subscribe: () => subscription,
    status: () => status,
    publish() {},
    flush: async () => {},
    close: async () => { subscription.stop(); status.stop() },
  }
  const js = {
    publish(subject, payload, options) {
      const record = { subject, n: JSON.parse(payload).n, msgID: options?.msgID }
      published.push(record)
      return sleep(ROUND_TRIP_MS).then(() => {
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
  return { published, stored, loadClient: async () => ({ wsconnect: async () => nc, jetstream: () => js, TimeoutError }) }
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
  assert.deepEqual(broker.stored.map(r => r.n), [...Array(41).keys()], 'stored in buffer order')
  assert.equal(broker.stored.at(-1).subject, 'up.mini:testing.control')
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
