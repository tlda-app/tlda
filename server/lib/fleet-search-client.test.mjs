// A fleet search request that the child never answers must end, and must say why.
//
// Before this, `FleetSearchClient._pending` had no timeout anywhere. Entries were
// removed on a reply, or by `_fail` when the child ERRORED or EXITED. A child that
// was alive but not replying therefore held every request FOREVER, and the only
// thing that ended them was the caller's own 45s WS deadline -- which reports a
// socket timeout and tells you nothing about why.
//
// That is the shape this box actually produces. The child is forked at
// PRIORITY_BELOW_NORMAL onto a 2-CPU machine, so it can be
// starved for minutes while the main thread stays healthy: measured 2026-09-03
// across a 20-minute outage, peak event-loop lag was 931ms. The priority is
// deliberate and stays -- communications win the box ahead of search -- so the
// requirement is that search DEGRADES rather than dies.
//
// The second test is the one that stops this fix becoming a new defect. A bound
// that fires on a healthy-but-slow search would turn working queries into errors,
// which is worse than the hang it replaces.
//
// The child is stubbed rather than forked because the condition under test is
// "the child does not reply" -- reproducing that with a real subprocess would mean
// arranging for a real starved CPU, which is neither deterministic nor faster.
// What is exercised is exactly the client-side bookkeeping that was missing.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { afterEach, beforeEach } from 'node:test'

import { DEFAULT_QUERY_TIMEOUT_MS, FleetSearchClient, lowerChildPriority } from './fleet-search-client.mjs'

// The client unrefs its timers so a search never holds the server open, and a
// stub child holds nothing either, so with no other handle Node 22 ends the
// run while a test is still waiting on a bound ("Promise resolution is still
// pending but the event loop has already resolved"). In the server, the server
// holds the loop. Here a test does.
let keepAlive
beforeEach(() => { keepAlive = setInterval(() => {}, 1000) })
afterEach(() => { clearInterval(keepAlive) })

// A child that accepts sends and replies only when the test tells it to.
class StubChild extends EventEmitter {
  constructor() {
    super()
    this.sent = []
  }
  send(message) {
    this.sent.push(message)
    // The real child answers a close handshake; without this `close()` waits
    // forever and every test that tidies up times out instead of failing on
    // what it was actually asserting.
    if (message?.kind === 'close') setImmediate(() => this.emit('message', { id: message.id }))
  }
  kill(signal) { this.killed = signal || true; this.emit('exit', null, signal || 'SIGKILL') }
}

class StubClient extends FleetSearchClient {
  _spawn(index) {
    const worker = this._workers[index] || { index, inflight: new Set() }
    this._workers[index] = worker
    worker.isReady = false
    worker.spawnedAt = performance.now()
    worker.ready = new Promise((resolve, reject) => { worker.resolveReady = resolve; worker.rejectReady = reject })
    worker.ready.catch(() => {})
    worker.child = new StubChild()
    // Same message and exit wiring as a real child, via the class rather than
    // a copy, and the same `ready` message a real child sends once it is up.
    worker.child.on('message', message => this._onChildMessage(worker, message))
    worker.child.on('exit', (code, signal) => this._onChildExit(worker, code, signal))
    const child = worker.child
    setImmediate(() => { if (worker.child === child && !child.killed) child.emit('message', { kind: 'ready' }) })
    return worker
  }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

test('document writes outlive query deadlines on one child while another answers search', { timeout: 5000 }, async () => {
  const previous = process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS
  const previousQueue = process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '100'
  process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = '75'
  const client = new StubClient('/nonexistent.db', { workers: 2 })
  let requestsSettled = Promise.resolve()
  try {
    await client.ready()
    const writer = client._workers[0].child
    const reader = client._workers[1].child
    const first = client.backfillDocHistory({ project: 'first', repoDir: '/example' })
    await tick()
    const second = client.indexDocVersion({ project: 'second', repoDir: '/example', hash: 'head' })
    const search = client.searchDocHistory('variance')
    requestsSettled = Promise.allSettled([first, second, search])
    assert.deepEqual(writer.sent.map(message => message.method), ['backfillDocHistory'])
    assert.deepEqual(reader.sent.map(message => message.method), ['searchDocHistory'])
    reader.emit('message', { id: reader.sent[0].id, result: { rows: [] } })
    assert.deepEqual(await search, { rows: [] })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(writer.killed, undefined, 'a query deadline must not abort the indexing transaction')
    assert.equal(client._queue.length, 0, 'the second write waits before timed transport admission')
    writer.emit('message', { id: writer.sent[0].id, result: { versions: 1 } })
    assert.deepEqual(await first, { versions: 1 })
    await tick()
    assert.equal(writer.sent[1].method, 'indexDocVersion')
    writer.emit('message', { id: writer.sent[1].id, result: { status: 'indexed' } })
    assert.deepEqual(await second, { status: 'indexed' })
    assert.equal(reader.sent.length, 1, 'no indexing write used the search child')
  } finally {
    await client.close()
    await requestsSettled
    if (previous == null) delete process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS
    else process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = previous
    if (previousQueue == null) delete process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS
    else process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = previousQueue
  }
})

test('a failed document write does not strand its successor', { timeout: 5000 }, async () => {
  const client = new StubClient('/nonexistent.db', { workers: 2 })
  let requestsSettled = Promise.resolve()
  try {
    await client.ready()
    const writer = client._workers[0].child
    const first = client.backfillDocHistory({ project: 'first', repoDir: '/example' })
    const second = client.indexDocVersion({ project: 'second', repoDir: '/example', hash: 'head' })
    requestsSettled = Promise.allSettled([first, second])
    await tick()
    writer.emit('message', { id: writer.sent[0].id, error: { message: 'git read failed' } })
    await assert.rejects(first, /git read failed/)
    await tick()
    assert.equal(writer.sent[1].method, 'indexDocVersion')
    writer.emit('message', { id: writer.sent[1].id, result: { status: 'indexed' } })
    assert.deepEqual(await second, { status: 'indexed' })
    assert.equal(writer.sent.length, 2)
  } finally { await client.close(); await requestsSettled }
})

test('client close settles document writes waiting before transport admission', { timeout: 5000 }, async () => {
  const client = new StubClient('/nonexistent.db', { workers: 2 })
  await client.ready()
  const first = client.backfillDocHistory({ project: 'first', repoDir: '/example' })
  const second = client.indexDocVersion({ project: 'second', repoDir: '/example', hash: 'head' })
  const requestsSettled = Promise.allSettled([first, second])
  await tick()
  await client.close()
  const results = await requestsSettled
  assert.ok(results.every(result => result.status === 'rejected' && /closed|exited/.test(result.reason.message)))
  await assert.rejects(client.indexDocVersion({ project: 'after-close' }), /closed/)
})

// Bounded so that WITHOUT the fix this fails in five seconds instead of hanging
// the suite forever -- an unbounded hang is indistinguishable from an infrastructure
// problem, which is the thing this whole change is about.
test('a request the child never answers rejects, and does not guess why', { timeout: 5000 }, async () => {
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '150'
  const client = new StubClient('/nonexistent.db', { workers: 1 })

  // Captured before the request: a recycle respawns, so `_workers[0].child` is
  // a NEW child by the time the assertion runs and would never look killed.
  const childBefore = client._workers[0].child
  const started = Date.now()
  await assert.rejects(
    client.searchAll({ query: 'anything' }),
    (error) => {
      // Name what happened and the things that cause it -- never one of them as
      // fact. This message used to assert "which is CPU starvation ... not your
      // query being too large", which the timeout cannot possibly know: on
      // 2026-09-12 it fired for a query whose agent term resolved to 435 ids
      // while the same box answered a trivial read in 563ms, and a chief spent
      // the night on the wrong cause because this sentence sounded certain.
      assert.match(error.message, /^search timed out: the fleet search child did not answer searchAll\(\) within 150ms of starting it, on search worker 0, after \d+ms waiting in the queue/)
      assert.match(error.message, /BELOW_NORMAL/)
      assert.match(error.message, /resolving to many ids/)
      assert.match(error.message, /TLDA_SEARCH_QUERY_TIMEOUT_MS/)
      // It must not re-acquire a confident single cause.
      assert.doesNotMatch(error.message, /not your query being too large/)

      // The timeout now CANCELS, by killing the child, so the message says so.
      // While it did not, the honest advice was to stop issuing queries -- each
      // retry added another uncancellable scan to a saturated box, and a chief
      // following the old "run a trivial search to check" advice four times in
      // two hours became a meaningful share of the load they were reporting.
      assert.match(error.message, /killed and restarted/)
      assert.match(error.message, /no longer running/)
      // The old text is now FALSE and must not survive: saying the query is
      // still running would send a reader to hunt a process that is gone.
      assert.doesNotMatch(error.message, /did NOT cancel/)
      assert.doesNotMatch(error.message, /still running and still holding/)
      // And it must never again tell anyone to issue a query to diagnose this.
      assert.doesNotMatch(error.message, /run a trivial search/)
      return true
    },
  )
  // It ended because of the bound, not because something else gave up later.
  assert.ok(Date.now() - started < 5000, 'must reject on its own bound, not hang')
  // The entry must not be left behind holding a resolve nobody will ever call.
  assert.equal(client._pending.size, 0)
  // The point of the change: the scan is actually stopped. `better-sqlite3` is
  // synchronous, so the child cannot read an IPC cancel or run a signal handler
  // while it is inside the query -- killing the process is the only thing that
  // reaches it. Asserting the wording without this would test the promise
  // rather than the behaviour.
  assert.ok(childBefore.killed, 'the timeout must kill the child, not just report')
})

test('the timeout names the one search it stopped, and does not claim others died with it', { timeout: 5000 }, async () => {
  // While requests queued inside the child, a kill took every search queued
  // there, and the message said so. The client now gives a child one request
  // at a time, so that sentence would be false.
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '150'
  const client = new StubClient('/nonexistent.db', { workers: 1 })
  const context = { requestId: 'search:named', caller: 'fleet:test', surface: 'search', payload: { query: 'skip <> x' } }

  await assert.rejects(
    client.searchAll('anything', { _requestContext: context }),
    (error) => {
      assert.match(error.message, /"requestId":"search:named"/)
      assert.match(error.message, /"query":"skip <> x"/)
      assert.match(error.message, /It was the only search on that worker; searches queued behind it were not cancelled/)
      assert.doesNotMatch(error.message, /cancelled with it/)
      assert.doesNotMatch(error.message, /in flight on that same worker/)
      return true
    },
  )
  assert.equal(client._pending.size, 0)
  await client.close()
})

test('CONTROL: a slow-but-live reply still succeeds and is not failed by the bound', async () => {
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '2000'
  const client = new StubClient('/nonexistent.db', { workers: 1 })

  const pending = client.searchAll({ query: 'anything' })
  // Comfortably slower than the 1000ms elapsed-log threshold, comfortably inside
  // the timeout: exactly the healthy-slow case this must not break.
  setTimeout(() => {
    const sent = client._workers[0].child.sent.at(-1)
    client._workers[0].child.emit('message', { id: sent.id, result: { results: ['ok'] } })
  }, 60)

  assert.deepEqual(await pending, { results: ['ok'] })
  assert.equal(client._pending.size, 0)
})

test('CONTROL: an error from the child still propagates as that error', async () => {
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '2000'
  const client = new StubClient('/nonexistent.db', { workers: 1 })

  const pending = client.searchAll({ query: 'anything' })
  setTimeout(() => {
    const sent = client._workers[0].child.sent.at(-1)
    client._workers[0].child.emit('message', { id: sent.id, error: { message: 'store exploded' } })
  }, 10)

  await assert.rejects(pending, /store exploded/)
  assert.equal(client._pending.size, 0)
})

// The point of a pool, and the two properties worth asserting about it. One
// child meant a single slow query blocked every other search, and recycling it
// on timeout cancelled queries that had done nothing wrong.
test('a query occupying one worker does not block a query on another', { timeout: 5000 }, async () => {
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '5000'
  const client = new StubClient('/nonexistent.db', { workers: 2 })

  // First request goes to a worker and is never answered.
  const stuck = client.searchAll({ query: 'slow' })
  // The send happens after the readiness handshake resolves, so the routing is
  // not observable until a tick has passed.
  await new Promise(resolve => setImmediate(resolve))
  const busy = client._workers.find(w => w.inflight.size === 1)
  assert.ok(busy, 'the first request occupies exactly one worker')

  // The second must be routed to the other worker rather than queued behind it.
  const quick = client.searchAll({ query: 'fast' })
  const other = client._workers.find(w => w !== busy)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(other.inflight.size, 1, 'the second request went to the idle worker')

  const quickId = other.child.sent.at(-1).id
  other.child.emit('message', { id: quickId, result: ['answered'] })
  assert.deepEqual(await quick, ['answered'], 'it answers while the other worker is still stuck')

  stuck.catch(() => {})
  await client.close()
})

// The append is async, so the tests poll rather than assume it has landed.
// Bounded: without the fix there is no file at all, which must fail fast,
// not hang the suite.
async function readRecycleLines(logPath, { expect = 1, timeout = 3000 } = {}) {
  const started = Date.now()
  for (;;) {
    try {
      const lines = readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
      if (lines.length >= expect) return lines.map(line => JSON.parse(line))
    } catch {
      // Not written yet.
    }
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${expect} recycle line(s) in ${logPath}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function withRecycleLog() {
  const dir = mkdtempSync(join(tmpdir(), 'search-recycle-'))
  const logPath = join(dir, 'search-recycles.log')
  const prevTimeout = process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS
  const prevQuery = process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS
  const prevLog = process.env.TLDA_SEARCH_RECYCLE_LOG
  process.env.TLDA_SEARCH_RECYCLE_LOG = logPath
  return {
    logPath,
    restore() {
      if (prevTimeout === undefined) delete process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS
      else process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = prevTimeout
      if (prevQuery === undefined) delete process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS
      else process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = prevQuery
      if (prevLog === undefined) delete process.env.TLDA_SEARCH_RECYCLE_LOG
      else process.env.TLDA_SEARCH_RECYCLE_LOG = prevLog
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('a timed-out request is logged durably, and its recycle logs nothing more', { timeout: 8000 }, async () => {
  // The ceiling-hit rate was unmeasurable: a SIGKILLed query writes no
  // slowquery row (better-sqlite3 never returns) and the TIMEOUT warn goes
  // to stdout, whose Fly buffer rolls in minutes. This line is the count.
  const log = withRecycleLog()
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '150'
  process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = '5000'
  try {
    const client = new StubClient('/nonexistent.db', { workers: 1 })
    const context = { requestId: 'search:test-timeout', caller: 'fleet:test', surface: 'search', payload: { query: 'anything' } }
    const slow = client.searchAll('anything', { _requestContext: context })
    // Two more behind it, still queued when the bound fires.
    const behind = [client.searchAll('next'), client.searchAll('after')]
    await assert.rejects(slow, /did not answer/)
    const [entry] = await readRecycleLines(log.logPath, { expect: 1 })
    assert.deepEqual(Object.keys(entry).sort(), ['context', 'kind', 'method', 'queuedCount', 'queuedMs', 'timeoutMs', 'ts', 'worker'])
    assert.equal(entry.kind, 'request-timeout')
    assert.equal(entry.worker, 0)
    assert.equal(entry.method, 'searchAll')
    assert.equal(entry.timeoutMs, 150)
    assert.equal(typeof entry.queuedMs, 'number')
    assert.ok(entry.queuedMs >= 0 && entry.queuedMs < 150, `queuedMs ${entry.queuedMs}`)
    assert.deepEqual(entry.context, context)
    assert.equal(entry.queuedCount, 2)
    // The two behind it run on the restarted worker and answer.
    for (const query of ['next', 'after']) {
      const { child, message } = await waitFor(() => sentTo(client, query), `${query} to be handed over`)
      child.emit('message', { id: message.id, result: [query] })
    }
    assert.deepEqual(await Promise.all(behind), [['next'], ['after']])
    // The recycle that follows is the same event wearing an exit: no second
    // line, or every timeout counts twice.
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal((await readRecycleLines(log.logPath, { expect: 1 })).length, 1)
    await client.close()
  } finally {
    log.restore()
  }
})

test('filtered history timeouts log bounded request shape and separate queue wait from execution', { timeout: 5000 }, async t => {
  const log = withRecycleLog()
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')))
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '2000'
  process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = '2000'
  const client = new StubClient('/nonexistent.db', { workers: 1 })
  const data = 'private-fixture-canary'
  const block = agentIds => ({ agentIds, from: data, to: data })
  const opts = { before: data, _requestContext: { caller: data, payload: { text: data } } }
  try {
    await client.ready()
    const busy = client.searchAll('hold')
    const child = client._workers[0].child
    // The first 256 blocks contain 501 + 255 supplied membership slots.
    // Neither member values nor blocks beyond the diagnostic budget are needed.
    const blocks = Array.from({ length: 257 }, () => block([data]))
    blocks[0] = block(Array(501).fill(data))
    Object.defineProperty(blocks[0].agentIds, 0, { get() { throw new Error('read a member value') } })
    Object.defineProperty(blocks, 256, { get() { throw new Error('read past diagnostic budget') } })
    process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = '50'
    const queued = client.queryChatHistoryBlocks({ ...opts, beforeId: -1, limit: 89, blocks })
    process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = '2000'
    const slow = client.queryChatHistoryBlocks({ ...opts, beforeId: 1234567, limit: 43, blocks: [block([data, data]), block([])] })
    const survivor = client.searchAll('next')
    const errors = []
    const rejected = (promise, pattern) => assert.rejects(promise, error => {
      assert.match(error.message, pattern)
      errors.push(error.message)
      return true
    })
    const neverStarted = rejected(queued, /never started/)
    const timedOut = rejected(slow, /was killed and restarted/)
    await neverStarted
    process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '100'
    child.emit('message', { id: child.sent[0].id, result: [] })
    await busy
    await timedOut
    const resumed = await waitFor(() => sentTo(client, 'next'), 'survivor on replacement child')
    resumed.child.emit('message', { id: resumed.message.id, result: [] })
    await survivor
    const entries = await readRecycleLines(log.logPath, { expect: 2 })
    const q = entries.find(row => row.kind === 'queue-timeout')
    const r = entries.find(row => row.kind === 'request-timeout')
    assert.deepEqual(q.history, { limitBucket: 100, hasBefore: 1, hasRowCursor: 0, blockCount: 257, countedBlocks: 256, countedMembers: 756, maxCountedMembers: 501 })
    assert.deepEqual(r.history, { limitBucket: 50, hasBefore: 1, hasRowCursor: 1, blockCount: 2, countedBlocks: 2, countedMembers: 2, maxCountedMembers: 2 })
    assert.equal(q.context, null)
    assert.equal(r.context, null)
    assert.equal(q.worker, null)
    assert.equal(q.queuedCount, 2)
    assert.equal(q.runMs, null)
    assert.ok(q.queuedMs >= 40)
    assert.equal(r.worker, 0)
    assert.equal(r.queuedCount, 1)
    assert.ok(r.queuedMs >= 40)
    assert.ok(r.runMs >= 90)
    assert.ok(!JSON.stringify(entries).includes(data))
    assert.ok(!errors.join('\n').includes(data))
    assert.ok(errors.every(message => message.includes('no request context') && !message.includes('countedMembers')))
    assert.ok(!warnings.join('\n').includes(data))
    assert.equal(client._pending.size, 0)
  } finally {
    await client.close()
    log.restore()
  }
})

test('a successful filtered history request does not inspect blocks for diagnostics', async () => {
  const client = new StubClient('/nonexistent.db', { workers: 1 })
  try {
    await client.ready()
    const opts = { get blocks() { assert.fail('successful request inspected the diagnostic shape') } }
    const read = client.queryChatHistoryBlocks(opts)
    const child = client._workers[0].child
    const [message] = child.sent
    assert.equal(message.args[0], opts)
    child.emit('message', { id: message.id, result: ['response'] })
    assert.deepEqual(await read, ['response'])
  } finally { await client.close() }
})

test('a worker exit nobody ordered is logged with the cancelled requests', { timeout: 8000 }, async () => {
  // Same hole, other direction: an unordered death rejected its waiters with
  // "exited (code)" and left no durable trace of what was lost with it.
  const log = withRecycleLog()
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '30000'
  try {
    const client = new StubClient('/nonexistent.db', { workers: 1 })
    const context = { requestId: 'search:test-exit', caller: 'fleet:test', surface: 'search', payload: { query: 'anything' } }
    const pending = client.searchAll('anything', { _requestContext: context })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(client._workers[0].inflight.size, 1)
    client._workers[0].child.kill('SIGTERM')
    await assert.rejects(pending, /exited/)
    const [entry] = await readRecycleLines(log.logPath, { expect: 1 })
    assert.equal(entry.kind, 'worker-exit')
    assert.equal(entry.worker, 0)
    assert.equal(entry.signal, 'SIGTERM')
    assert.deepEqual(entry.cancelled, [context])
    await client.close()
  } finally {
    log.restore()
  }
})

test('recycling one worker does not cancel queries on the others', { timeout: 5000 }, async () => {
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '5000'
  const client = new StubClient('/nonexistent.db', { workers: 2 })

  const doomed = client.searchAll({ query: 'doomed' })
  await new Promise(resolve => setImmediate(resolve))
  const busy = client._workers.find(w => w.inflight.size === 1)
  const survivor = client.searchAll({ query: 'survivor' })
  await new Promise(resolve => setImmediate(resolve))
  const other = client._workers.find(w => w !== busy)

  client._recycle(busy, 'a test said so')
  await assert.rejects(doomed, /restarted because a test said so/)

  // The survivor is untouched: its worker was never killed, and it still answers.
  const survivorId = other.child.sent.at(-1).id
  other.child.emit('message', { id: survivorId, result: ['still here'] })
  assert.deepEqual(await survivor, ['still here'], 'a recycle is confined to its own worker')

  await client.close()
})

// Every child the client has had, so a test can find the one a request went to
// across a recycle.
function sentTo(client, query) {
  for (const worker of client._workers) {
    const message = worker.child.sent.find(m => m.method === 'searchAll' && m.args?.[0] === query)
    if (message) return { worker, child: worker.child, message }
  }
  return null
}

async function waitFor(predicate, what, timeout = 3000) {
  const started = Date.now()
  for (;;) {
    const value = predicate()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

// The defect: one slow query was killed at the bound and took every request
// queued behind it on that child, which was 58% of the timeouts.
test('a slow query times out at the execution bound while a fast query queued behind it succeeds', { timeout: 5000 }, async () => {
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '150'
  process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = '1000'
  const client = new StubClient('/nonexistent.db', { workers: 1 })
  try {
    const started = Date.now()
    const slow = client.searchAll('slow')
    const fast = client.searchAll('fast')
    const { child: slowChild } = await waitFor(() => sentTo(client, 'slow'), 'the slow query to be handed over')
    // One request per child: the fast one waits in the client, not in the child.
    assert.equal(sentTo(client, 'fast'), null, 'the fast query is not sent to a child that is running one')

    await assert.rejects(slow, /search timed out: .* within 150ms of starting it/)
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 140 && elapsed < 900, `the slow query failed at its own bound, after ${elapsed}ms`)
    assert.ok(slowChild.killed, 'the child running it was killed')

    const handed = await waitFor(() => sentTo(client, 'fast'), 'the fast query to reach the restarted worker')
    assert.notEqual(handed.child, slowChild, 'it ran on the restarted child')
    handed.child.emit('message', { id: handed.message.id, result: ['fast answer'] })
    assert.deepEqual(await fast, ['fast answer'])
    assert.equal(client._pending.size, 0)
  } finally {
    await client.close()
  }
})

test('a request that waits past the queue bound is rejected alone, and no running search is stopped', { timeout: 5000 }, async () => {
  const log = withRecycleLog()
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '5000'
  process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = '150'
  const client = new StubClient('/nonexistent.db', { workers: 1 })
  try {
    const running = client.searchAll('running')
    const { child, message } = await waitFor(() => sentTo(client, 'running'), 'the first query to be handed over')
    const context = { requestId: 'search:queued', caller: 'fleet:test', surface: 'search', payload: { query: 'queued' } }
    const queued = client.searchAll('queued', { _requestContext: context })

    await assert.rejects(queued, error => {
      assert.match(error.message, /^search timed out waiting for a worker: searchAll\(\) waited 150ms in the fleet search queue and never started/)
      assert.match(error.message, /"requestId":"search:queued"/)
      assert.match(error.message, /no running search was stopped/)
      assert.match(error.message, /worker 0 running searchAll\(\) for \d+ms/)
      return true
    })
    assert.ok(!child.killed, 'the running query\'s worker was not killed')
    assert.equal(sentTo(client, 'queued'), null, 'the expired request never reached a child')

    child.emit('message', { id: message.id, result: ['still answered'] })
    assert.deepEqual(await running, ['still answered'])
    const [entry] = await readRecycleLines(log.logPath, { expect: 1 })
    assert.equal(entry.kind, 'queue-timeout')
    assert.equal(entry.timeoutMs, 150)
    assert.deepEqual(entry.context, context)
    assert.equal(client._pending.size, 0)
  } finally {
    await client.close()
    log.restore()
  }
})

test('close() rejects the requests still waiting in the client queue', { timeout: 5000 }, async () => {
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '5000'
  process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = '5000'
  const client = new StubClient('/nonexistent.db', { workers: 1 })
  const running = client.searchAll('running')
  running.catch(() => {})
  await waitFor(() => sentTo(client, 'running'), 'the first query to be handed over')
  const queued = Promise.allSettled([client.searchAll('one'), client.searchAll('two')])
  await client.close()
  for (const outcome of await queued) {
    assert.equal(outcome.status, 'rejected')
    assert.match(outcome.reason.message, /^the fleet search client closed while searchAll\(\) was waiting in its queue, after \d+ms; it never started/)
  }
  assert.equal(client._queue.length, 0)
})

// Priority lowering is advisory. Under a sandbox fence setPriority throws
// EACCES; the old code killed the just-spawned child and threw, which killed
// the server boot that spawned it. A bogus pid throws ESRCH the same way the
// fence throws EACCES — through the same catch — so it pins the behavior
// without needing the fence.
test('a priority denial warns and continues rather than killing the boot', () => {
  const warnings = []
  const originalWarn = console.warn
  console.warn = message => warnings.push(String(message))
  try {
    assert.doesNotThrow(() => lowerChildPriority(-1))
  } finally {
    console.warn = originalWarn
  }
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /could not lower search process priority/)
})

test('default per-query timeout is calibrated to 12s, and close() settles if a worker exits before answering close', { timeout: 5000 }, async () => {
  assert.equal(DEFAULT_QUERY_TIMEOUT_MS, 12_000)
  process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS = '5000'
  process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS = '5000'
  const client = new StubClient('/nonexistent.db', { workers: 1 })
  const running = client.searchAll('running')
  await waitFor(() => sentTo(client, 'running'), 'the running query to be handed over')

  // Simulate a worker child that crashes/exits on close instead of replying to
  // `{ kind: 'close' }` (e.g. an in-flight SIGKILL recycle racing close()).
  const child = client._workers[0].child
  child.send = (message) => {
    child.sent.push(message)
    if (message?.kind === 'close') setImmediate(() => child.emit('exit', null, 'SIGKILL'))
  }

  await client.close()
  await assert.rejects(running, /exited/)
  assert.equal(client._pending.size, 0, 'close() leaves zero dangling waiters when child exits')
})

test('a slow request is logged with its queue wait, its run and what held the pool', { timeout: 5000 }, async () => {
  const previousLog = process.env.TLDA_SEARCH_REQUEST_LOG_MS
  const previousHome = process.env.HOME
  const home = mkdtempSync(join(tmpdir(), 'tlda-search-slow-'))
  mkdirSync(join(home, '.config', 'tlda'), { recursive: true })
  process.env.TLDA_SEARCH_REQUEST_LOG_MS = '40'
  process.env.HOME = home
  const client = new StubClient('/nonexistent.db', { workers: 2 })
  try {
    await client.ready()
    const [w0, w1] = client._workers.map(worker => worker.child)
    const ranked = client.searchAll('the', { limit: 50 })
    const other = client.searchAll('variance', { limit: 50 })
    await tick()
    const thread = client.queryChatHistoryBlocks({ blocks: [], limit: 50 })
    await tick()
    assert.equal(client._queue.length, 1, 'the thread read waits: both workers are busy')
    await new Promise(resolve => setTimeout(resolve, 60))
    w1.emit('message', { id: w1.sent[0].id, result: [] })
    await other
    await tick()
    assert.equal(w1.sent[1].method, 'queryChatHistoryBlocks')
    w1.emit('message', { id: w1.sent[1].id, result: [] })
    await thread
    w0.emit('message', { id: w0.sent[0].id, result: [] })
    await ranked
    await new Promise(resolve => setTimeout(resolve, 50))
    const entries = readFileSync(join(home, '.config', 'tlda', 'slowquery.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const entry = entries.find(e => e.method === 'queryChatHistoryBlocks')
    assert.equal(entry.kind, 'fleet-search-request')
    assert.ok(entry.queuedMs >= 40, `queuedMs ${entry.queuedMs}`)
    assert.ok(entry.runMs < entry.queuedMs, `runMs ${entry.runMs}`)
    assert.equal(entry.worker, 1)
    assert.match(entry.waitedBehind, /worker 0 running searchAll\(\)/)
  } finally {
    await client.close()
    if (previousLog === undefined) delete process.env.TLDA_SEARCH_REQUEST_LOG_MS
    else process.env.TLDA_SEARCH_REQUEST_LOG_MS = previousLog
    process.env.HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  }
})
