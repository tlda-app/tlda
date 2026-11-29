import { fork } from 'node:child_process'
import { appendFile } from 'node:fs'
import { constants as osConstants, homedir, setPriority } from 'node:os'
import { join } from 'node:path'

import { loadServerConfig } from '../../shared/config.mjs'
import { chainDocumentHistory } from './doc-history-index.mjs'

const METHODS = [
  'agentIdsByNameFragment',
  'agentIdsWithModels',
  'backfillDocHistory',
  'distinctAgentModels',
  'getAgentsByIds',
  'getChatContext',
  'getFleetEventsPage',
  'getSearchStats',
  'indexDocVersion',
  'queryChatHistory',
  'queryChatHistoryBlocks',
  'resolveAgentQuery',
  'resolveAgentSelector',
  'resolveAgentSpans',
  'searchAll',
  'searchDocHistory',
]

const DOC_HISTORY_WRITES = new Set(['indexDocVersion', 'backfillDocHistory'])

function requestContext(args) {
  for (const arg of args || []) {
    if (arg?._requestContext) return arg._requestContext
  }
  return null
}

// Only the two timeout handlers inspect history arguments. A read killed
// inside SQLite cannot return worker counters; these are supplied list
// lengths, before cursor pruning and deduplication. Never read member values.
function timeoutDetails(waiter) {
  if (waiter.method !== 'queryChatHistoryBlocks') return { context: waiter.context || null }
  const runMs = waiter.startedAt === undefined ? null : Math.round(performance.now() - waiter.startedAt)
  const { blocks, before, beforeId, limit = 50 } = waiter.args[0] || {}
  const blockCount = Array.isArray(blocks) ? blocks.length : 0
  const countedBlocks = Math.min(blockCount, 256)
  let countedMembers = 0
  let maxCountedMembers = 0
  for (let i = 0; i < countedBlocks; i++) {
    const members = blocks[i]?.agentIds
    const count = Array.isArray(members) ? members.length : 0
    countedMembers += count
    maxCountedMembers = Math.max(maxCountedMembers, count)
  }
  // Inclusive bucket ceilings; 501 means above the subscription window cap.
  let limitBucket = null
  if (Number.isSafeInteger(limit) && limit >= 0) {
    limitBucket = [0, 10, 50, 100, 500].find(ceiling => limit <= ceiling) ?? 501
  }
  return {
    context: null,
    runMs,
    history: {
      limitBucket, hasBefore: before ? 1 : 0,
      hasRowCursor: before && Number.isSafeInteger(beforeId) && beforeId > 0 ? 1 : 0,
      blockCount, countedBlocks, countedMembers, maxCountedMembers,
    },
  }
}

/**
 * Lower a search child's priority, best-effort.
 *
 * The priority is deliberate and stays — communications win the box ahead of
 * search — but it is a scheduling preference, not a precondition. Under a
 * sandbox fence `setPriority` throws EACCES; killing the child over that (and
 * with it the server boot that spawned it) turns "search runs at default
 * priority" into "no server". Same convention as the build worker, which
 * already treats this call as advisory.
 */
export function lowerChildPriority(pid) {
  try {
    setPriority(pid, osConstants.priority.PRIORITY_BELOW_NORMAL)
  } catch (error) {
    // Scheduling preference, not a precondition: default priority still
    // serves, and throwing here would kill the server boot that spawned us.
    console.warn(`[fleet-search] could not lower search process priority, continuing at default: ${error?.message || error}`)
  }
}

// How long a request may wait in the client queue for a worker before we give
// up on it. It no longer bounds execution; DEFAULT_QUERY_TIMEOUT_MS does that,
// from the moment a request is handed to a child.
//
// There was no bound here at all. `_pending` entries were removed on a reply, or
// by `_fail` when the child ERRORED or EXITED -- so a child that was alive but
// not answering held every request forever, and the caller's own 45s WS deadline
// was the only thing that ended them.
//
// That is not hypothetical: this child is forked at PRIORITY_BELOW_NORMAL, and
// the server box is 2 CPUs with no swap that also runs builds. A build saturates
// both cores, the child gets almost no CPU, and the main thread -- being NORMAL
// -- keeps its event loop clean the whole time. Measured 2026-09-03 during a
// 20-minute outage: peak event-loop lag 931ms, so every main-thread instrument
// reported health while search returned nothing.
//
// Default is below the 45s caller deadline on purpose, so this named error wins
// the race and the caller learns the child is starved rather than seeing a
// generic socket timeout. It is well above any healthy search, so a slow-but-live
// query still completes rather than being failed by this bound.
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

function requestTimeoutMs() {
  const configured = Number(process.env.TLDA_SEARCH_REQUEST_TIMEOUT_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_REQUEST_TIMEOUT_MS
}

// How long one search may RUN in a child, from the handoff to that child.
//
// A child runs one query at a time (better-sqlite3 is synchronous), and this
// binding has no sqlite3_interrupt or progress handler, so the only way to stop
// a query is to kill its process. Requests used to be sent to a child as they
// arrived and queue in its IPC buffer, so the kill that stopped one slow query
// at 30 s took every request queued behind it: 58% of the timeouts in
// search-recycles.log were those bystanders (2026-11-15). Now the client holds
// client holds the queue and hands each child one request at a time, so a kill
// takes only the query that was running, and that query fails after this bound
// instead of holding its worker for 30 s. Calibrated above multi-term trigram
// phrase scans (~3.3-4.4 s on the 43.8 GB store under BELOW_NORMAL priority)
// while remaining strictly below the 30 s queue-wait bound.
export const DEFAULT_QUERY_TIMEOUT_MS = 12_000

function queryTimeoutMs() {
  const configured = Number(process.env.TLDA_SEARCH_QUERY_TIMEOUT_MS)
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_QUERY_TIMEOUT_MS
}

// A request context as it can be read in one line of an error.
function describeContext(context) {
  if (!context) return 'no request context'
  let text
  try { text = JSON.stringify(context) } catch { return 'an unprintable request context' }
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

// Where a search timeout or worker death is recorded durably, as JSON lines.
// stdout alone is a stakeout, not an instrument: the Fly log buffer rolls in
// minutes, so a ceiling hit is only readable by whoever is tailing at the
// instant it fires. A SIGKILLed query writes no slowquery row either —
// better-sqlite3 never returns — so before this the hit rate was
// unmeasurable: inferred from 20-28.6s completions kissing the bound, never
// counted. Separate file from slowquery.log, same directory: the schemas
// differ (no ms/sql here) and slowquery parsers assume theirs.
// Env-overridable so tests assert against the real writer.
function recycleLogFile() {
  return process.env.TLDA_SEARCH_RECYCLE_LOG || join(homedir(), '.config', 'tlda', 'search-recycles.log')
}

// Slow requests go beside the fleet store's [slowquery] lines and the
// document search's, in the file those are read from.
const slowRequestMs = () => Number(process.env.TLDA_SEARCH_REQUEST_LOG_MS || 1000)
function slowQueryLogFile() {
  return join(homedir(), '.config', 'tlda', 'slowquery.log')
}

function logSearchRecycle(entry) {
  let line
  try {
    line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n'
  } catch {
    return
  }
  appendFile(recycleLogFile(), line, err => {
    if (err) console.warn(`[fleet-search-request] recycle-log append failed: ${err.message}`)
  })
}

// What this error may and may not assert.
//
// It used to name CPU starvation as the cause, in those words, and rule out the
// alternative. The timeout cannot distinguish those. All it observes is that no
// reply arrived in time.
//
// It was wrong, and expensively. On 2026-09-12 `from:skip & project:tlda` hit
// this bound because `project:tlda` resolves to 435 agents and the read then
// cost ~86ms per id; seconds later the same server answered a trivial read in
// 563ms, so the box was not starved and the query was exactly the thing this
// message swore it was not. A chief spent the night chasing CPU starvation on
// the strength of that sentence and repeated it to Skip as fact.
//
// The advice it then gave was worse, because it was actionable and false. It
// told the reader to run a trivial search to tell the two causes apart, and
// said a retry would queue behind the same child. Neither was true while the
// timeout did not cancel anything: each suggested query added another
// uncancellable scan to a box already saturated. Measured on 2026-09-12, the
// child held ~52 MB/s of disk reads for sixteen minutes after the last caller
// had given up.
//
// The timeout now cancels, by killing the child and letting the exit handler
// respawn it, so that text would describe a state that can no longer happen.
// What the bound still cannot do is tell you WHY, so it does not guess.
//
// It used to add that every other search in flight on the worker was cancelled
// with it. While requests queued inside the child that was true; the client now
// gives a child one request at a time, so the killed query is the only one.
function searchTimeoutError({ method, timeoutMs, worker, queuedMs, context }) {
  return new Error(
    `search timed out: the fleet search child did not answer ${method}() within ${timeoutMs}ms of `
    + `starting it, on search worker ${worker}, after ${Math.round(queuedMs)}ms waiting in the queue `
    + `(request: ${describeContext(context)}). That worker was killed and restarted, so the query is no `
    + `longer running. It was the only search on that worker; searches queued behind it were not `
    + `cancelled and run on the next free worker. `
    + `Retrying is safe, but the same query will probably take the same time. `
    + `Why it happened, in the order worth suspecting: the query was expensive (an agent `
    + `term resolving to many ids is the usual cause, and a label like project:<name> can `
    + `resolve to hundreds); or the child is starved, since it runs at BELOW_NORMAL `
    + `priority so that communications win the box ahead of search. This bound cannot tell `
    + `you which. Raise TLDA_SEARCH_QUERY_TIMEOUT_MS if it is too tight for a `
    + `legitimately slow search.`,
  )
}

// A request that never reached a child: every worker was busy or restarting
// for the whole queue-wait bound. What each worker was doing is known here, so
// it is said here.
function queueTimeoutError({ method, timeoutMs, context, workers }) {
  return new Error(
    `search timed out waiting for a worker: ${method}() waited ${timeoutMs}ms in the fleet search queue `
    + `and never started (request: ${describeContext(context)}). It was removed from the queue; no running `
    + `search was stopped. Workers at that moment: ${workers}. Raise TLDA_SEARCH_REQUEST_TIMEOUT_MS to let `
    + `requests wait longer, or searchWorkers in server.yaml to run more at once.`,
  )
}

// How many search children to run.
//
// One was the original, and one is why a single slow query made search look
// broken: every other search queued behind it, and recycling it on timeout took
// the innocent ones too. A pool lets a slow query occupy its own worker while
// the rest keep answering, and confines a recycle to the queries on that child.
//
// Configurable because the right number is a property of the box, not of the
// code, and it lives in the deployment's `server.yaml` rather than an
// environment variable so a wrong value is a diff someone can read.
//
// Cost per child, measured on the live box rather than guessed: Pss 60.7 MB,
// of which 33.7 MB is private dirty — most of an RSS reading is shared pages
// counted again in every process, which is what makes RSS the wrong number for
// "what does one more of these cost". Against 2.4 GB available there, four is
// comfortable. It is still a knob because the fleet database grows and the box
// it runs on is about to change.
const DEFAULT_SEARCH_WORKERS = 4

function searchWorkerCount() {
  let configured
  try {
    configured = Number(loadServerConfig().searchWorkers)
  } catch {
    // A CLI or a test may run with no deployment config at all; the default is
    // not worth a startup failure.
    configured = NaN
  }
  if (!Number.isFinite(configured) || configured < 1) return DEFAULT_SEARCH_WORKERS
  return Math.floor(configured)
}

export class FleetSearchClient {
  constructor(dbPath, { workers = null } = {}) {
    this.dbPath = dbPath
    this._seq = 0
    // Every unsettled request, queued or running, by id.
    this._pending = new Map()
    // Requests not yet handed to a child, oldest first.
    this._queue = []
    this._closed = false
    this._workers = []
    const count = Number.isFinite(workers) && workers >= 1 ? Math.floor(workers) : searchWorkerCount()
    for (let i = 0; i < count; i++) this._spawn(i)
    // Use the feeder's ordering before timed transport admission. A valid
    // transaction may outlast the queue bound; its successor has not entered
    // that queue until the prior write's handler has returned.
    for (const method of METHODS) this[method] = (...args) => DOC_HISTORY_WRITES.has(method) && !this._closed
      ? chainDocumentHistory(this, () => this._call(method, args))
      : this._call(method, args)
  }

  _spawn(index) {
    const worker = this._workers[index] || { index, inflight: new Set() }
    this._workers[index] = worker
    worker.isReady = false
    worker.spawnedAt = performance.now()
    worker.ready = new Promise((resolve, reject) => {
      worker.resolveReady = resolve
      worker.rejectReady = reject
    })
    // `ready()` callers may never look; a child that dies before ready must
    // not become an unhandled rejection.
    worker.ready.catch(() => {})
    worker.child = fork(new URL('./fleet-search-process.mjs', import.meta.url), [], {
      env: { ...process.env, TLDA_FLEET_DB: this.dbPath },
      serialization: 'advanced',
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
    lowerChildPriority(worker.child.pid)
    worker.child.on('message', message => this._onChildMessage(worker, message))
    worker.child.on('error', error => this._fail(worker, error))
    worker.child.on('exit', (code, signal) => this._onChildExit(worker, code, signal))
    return worker
  }

  // Separate from `_spawn` for the same reason as `_onChildExit`: the tests
  // stub the child, and must drive this handler rather than a copy of it.
  _onChildMessage(worker, message) {
    if (message?.kind === 'ready') {
      if (message.docHistoryPath) this.docHistoryPath = message.docHistoryPath
      worker.isReady = true
      worker.resolveReady()
      this._drain()
      return
    }
    const waiter = this._pending.get(message?.id)
    if (!waiter) return
    this._pending.delete(message.id)
    worker.inflight.delete(message.id)
    if (waiter.timer) clearTimeout(waiter.timer)
    const now = performance.now()
    const elapsedMs = now - waiter.queuedAt
    if (elapsedMs >= slowRequestMs()) {
      // Queue and run apart: a thread read that took 2 s because it waited
      // behind four ranked searches and one that ran for 2 s need different
      // fixes, and the total alone cannot say which (R46, 2026-11-29).
      const entry = {
        ts: new Date().toISOString(), kind: 'fleet-search-request', method: waiter.method,
        ms: Math.round(elapsedMs), queuedMs: Math.round(waiter.startedAt - waiter.queuedAt), runMs: Math.round(now - waiter.startedAt),
        worker: waiter.workerIndex ?? null, waitedBehind: waiter.waitedBehind || null, context: waiter.context || null,
      }
      console.warn(`[fleet-search-request] ${elapsedMs.toFixed(1)}ms queued ${entry.queuedMs}ms ran ${entry.runMs}ms on worker ${entry.worker}`
        + `${entry.waitedBehind ? ` behind: ${entry.waitedBehind}` : ''} ${JSON.stringify(waiter.context || {})}`)
      appendFile(slowQueryLogFile(), JSON.stringify(entry) + '\n', err => {
        if (err) console.warn(`[fleet-search-request] slowquery-log append failed: ${err.message}`)
      })
    }
    if (message.error) {
      const error = new Error(message.error.message)
      error.processStack = message.error.stack
      waiter.reject(error)
    } else {
      if (message.meta?.autoWindowSince && Array.isArray(message.result)) {
        Object.defineProperty(message.result, 'autoWindowSince', {
          value: message.meta.autoWindowSince,
          configurable: true,
        })
      }
      waiter.resolve(message.result)
    }
    this._drain()
  }

  // Separate from `_spawn` so a caller that supplies its own child — the tests
  // stub one rather than forking, because "the child never replies" is not
  // reproducible with a real subprocess — wires the same exit behaviour instead
  // of a copy of it that can drift.
  _onChildExit(worker, code, signal) {
    if (this._closed) {
      this._fail(worker, new Error(`fleet search process exited (${code ?? signal})`))
      return
    }
    // A recycle is a deliberate kill, and the waiters that die with it did
    // nothing wrong — say which it was rather than reporting a bare exit.
    const reason = worker.recycleReason
    worker.recycleReason = null
    // A deliberate recycle is already logged where the timeout fired, with the
    // bound and the query. An exit nobody ordered has no other record anywhere
    // — log it here, before _fail clears the waiters carrying the contexts.
    if (!reason) {
      logSearchRecycle({
        kind: 'worker-exit',
        worker: worker.index,
        code: code ?? null,
        signal: signal ?? null,
        cancelled: [...worker.inflight].map(waiterId => this._pending.get(waiterId)?.context || null),
      })
    }
    this._fail(worker, new Error(reason
      ? `the fleet search child was restarted because ${reason}; the search running on that child was cancelled with it`
      : `fleet search process exited (${code ?? signal})`))
    this._spawn(worker.index)
  }

  // Kill one child so an uncancellable query stops consuming the box. Safe to
  // call more than once: the second kill finds no child, and `_closed` keeps
  // shutdown from respawning. Only this worker's query is affected.
  _recycle(worker, reason) {
    if (this._closed || !worker?.child) return
    worker.recycleReason = reason
    worker.isReady = false
    try { worker.child.kill('SIGKILL') } catch { /* already gone */ }
  }

  _fail(worker, error) {
    worker.isReady = false
    worker.rejectReady?.(error)
    for (const id of worker.inflight) {
      const waiter = this._pending.get(id)
      if (!waiter) continue
      this._pending.delete(id)
      if (waiter.timer) clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    worker.inflight.clear()
  }

  // What each worker is doing, for a queue-timeout message.
  _describeWorkers() {
    const now = performance.now()
    return this._workers.map(worker => {
      const runningId = [...worker.inflight][0]
      const running = runningId === undefined ? null : this._pending.get(runningId)
      if (running) return `worker ${worker.index} running ${running.method}() for ${Math.round(now - running.startedAt)}ms`
      if (!worker.isReady) return `worker ${worker.index} starting for ${Math.round(now - worker.spawnedAt)}ms`
      return `worker ${worker.index} idle`
    }).join('; ')
  }

  // Hand queued requests to ready workers, with document writes on one child.
  // Called whenever that can change: a request queued, a reply, a child ready.
  _drain() {
    if (this._closed) return
    for (const worker of this._workers) {
      if (!this._queue.length) return
      if (!worker.isReady || worker.inflight.size) continue
      // SQLite has one writer. Keep document ingestion on one child, leaving
      // the other search children able to answer while a large commit writes.
      const next = worker.index === 0 ? 0 : this._queue.findIndex(waiter => !DOC_HISTORY_WRITES.has(waiter.method))
      if (next < 0) continue
      this._dispatch(worker, this._queue.splice(next, 1)[0])
    }
  }

  _dispatch(worker, waiter) {
    clearTimeout(waiter.timer)
    waiter.timer = null
    waiter.startedAt = performance.now()
    const queuedMs = waiter.startedAt - waiter.queuedAt
    // What held the pool while this request waited, read as it leaves the
    // queue: the slow-request line below names it, so a wait is attributed.
    if (queuedMs >= slowRequestMs() / 2) waiter.waitedBehind = this._describeWorkers()
    waiter.workerIndex = worker.index
    // Query deadlines cancel reads, not indexing transactions. Large commits
    // can legitimately take longer to write; killing them rolls the work back.
    // Queued requests retain the existing queue-wait bound.
    if (!DOC_HISTORY_WRITES.has(waiter.method)) {
      const timeoutMs = queryTimeoutMs()
      waiter.timer = setTimeout(() => {
        // Logged durably before the deletes: what timed out, on which worker,
        // how long it had waited, and how many requests were still queued.
        const details = timeoutDetails(waiter)
        logSearchRecycle({
          kind: 'request-timeout',
          worker: worker.index,
          method: waiter.method,
          timeoutMs,
          queuedMs: Math.round(queuedMs),
          ...details,
          queuedCount: this._queue.length,
        })
        this._pending.delete(waiter.id)
        worker.inflight.delete(waiter.id)
        console.warn(`[fleet-search-request] TIMEOUT after ${timeoutMs}ms running ${waiter.method} on worker ${worker.index} ${JSON.stringify(details.history ?? details.context ?? {})}`)
        waiter.reject(searchTimeoutError({ method: waiter.method, timeoutMs, worker: worker.index, queuedMs, context: details.context }))
        // `better-sqlite3` is synchronous, so the child's event loop is inside
        // the query and cannot read an IPC cancel or run a signal handler.
        // Killing the process is the only thing that reaches it. The `exit`
        // handler respawns it, and its `ready` drains the queue.
        this._recycle(worker, `a ${waiter.method}() request exceeded ${timeoutMs}ms`)
      }, timeoutMs)
      waiter.timer.unref?.()
    }
    worker.inflight.add(waiter.id)
    worker.child.send({ id: waiter.id, method: waiter.method, args: waiter.args })
  }

  _call(method, args) {
    if (this._closed) return Promise.reject(new Error('fleet search client is closed'))
    return new Promise((resolve, reject) => {
      const id = ++this._seq
      const waitMs = requestTimeoutMs()
      const waiter = { id, method, args, context: requestContext(args), queuedAt: performance.now(), resolve, reject }
      // The queue-wait bound. Only a request still in the queue is affected:
      // it is removed and rejected alone, and no running search is stopped.
      waiter.timer = setTimeout(() => {
        const at = this._queue.indexOf(waiter)
        if (at < 0) return
        this._queue.splice(at, 1)
        this._pending.delete(id)
        const queuedMs = Math.round(performance.now() - waiter.queuedAt)
        const workers = this._describeWorkers()
        const details = timeoutDetails(waiter)
        logSearchRecycle({
          kind: 'queue-timeout',
          worker: null,
          method,
          timeoutMs: waitMs,
          queuedMs,
          ...details,
          queuedCount: this._queue.length,
          workers,
        })
        console.warn(`[fleet-search-request] QUEUE TIMEOUT after ${waitMs}ms ${method} ${JSON.stringify(details.history ?? details.context ?? {})}`)
        reject(queueTimeoutError({ method, timeoutMs: waitMs, context: details.context, workers }))
      }, waitMs)
      // Never hold the process open on account of an in-flight search.
      waiter.timer.unref?.()
      this._pending.set(id, waiter)
      this._queue.push(waiter)
      this._drain()
    })
  }

  ready() { return Promise.all(this._workers.map(worker => worker.ready)) }

  async close() {
    if (this._closed) return
    this._closed = true
    // Requests that never reached a child end now, with their queue time;
    // nothing is left to hand them to.
    const now = performance.now()
    for (const waiter of this._queue.splice(0)) {
      clearTimeout(waiter.timer)
      this._pending.delete(waiter.id)
      waiter.reject(new Error(`the fleet search client closed while ${waiter.method}() was waiting in its queue, `
        + `after ${Math.round(now - waiter.queuedAt)}ms; it never started (request: ${describeContext(waiter.context)})`))
    }
    await Promise.all(this._workers.map(worker => new Promise(resolve => {
      if (!worker.child || worker.child.killed || worker.child.exitCode != null || worker.child.signalCode != null) {
        this._fail(worker, new Error('fleet search client closed'))
        resolve()
        return
      }
      const id = ++this._seq
      this._pending.set(id, { resolve, reject: resolve })
      worker.inflight.add(id)
      try {
        worker.child.send({ id, kind: 'close' })
      } catch {
        this._pending.delete(id)
        worker.inflight.delete(id)
        this._fail(worker, new Error('fleet search client closed'))
        resolve()
      }
    })))
    for (const worker of this._workers) {
      try { worker.child.kill() } catch { /* already gone */ }
    }
  }
}
