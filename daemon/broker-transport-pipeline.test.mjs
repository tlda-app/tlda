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

function slowBroker({ refuse = () => false } = {}) {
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
        if (refuse(record, published.length)) throw new Error(`refused ${record.n}`)
        stored.push(record)
        return { seq: stored.length }
      })
    },
  }
  return { published, stored, loadClient: async () => ({ wsconnect: async () => nc, jetstream: () => js }) }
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

test('a refused publish keeps that record and every later one, and the retry carries the same ids', async t => {
  let refusedOnce = false
  // The broker refuses record 5 once; records after it in the same window are stored.
  const broker = slowBroker({ refuse: record => { if (record.n === 5 && !refusedOnce) { refusedOnce = true; return true } return false } })
  const daemon = transport(t, broker)
  for (let n = 0; n < 10; n++) daemon.send({ type: 'activity-event', n })
  const firstIds = new Map()
  await daemon.start()
  const started = Date.now()
  while (daemon.bufferDepth() > 0 && Date.now() - started < 10_000) await sleep(5)
  assert.equal(daemon.bufferDepth(), 0, 'the retry delivers the rest')
  for (const record of broker.published) {
    if (!firstIds.has(record.n)) firstIds.set(record.n, record.msgID)
    assert.equal(record.msgID, firstIds.get(record.n), `record ${record.n} is republished under the id it was first sent with`)
  }
  // Every record has an id, so the broker can drop a second copy of 6..9.
  assert.ok([...firstIds.values()].every(id => typeof id === 'string' && id.length > 0))
  assert.equal(new Set(firstIds.values()).size, 10, 'ids are distinct per record')
  // 0..4 were removed before the failure and never sent again.
  for (let n = 0; n < 5; n++) assert.equal(broker.published.filter(r => r.n === n).length, 1, `record ${n} sent once`)
  assert.ok(broker.published.filter(r => r.n === 5).length >= 2, 'the refused record is sent again')
})
