// Exercise the actual executor entry's event handlers. Preparation, sockets,
// and process creation are controlled here; real process-group cancellation
// is covered separately by build-process-tree.test.mjs and deployed acceptance.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import { EXECUTOR_PROTOCOL_VERSION } from '../build-executor-protocol.mjs'

const entry = new URL(process.argv[2])
const scenario = process.argv[3]
const root = mkdtempSync(join(tmpdir(), 'tlda-executor-shutdown-'))
const originalExit = process.exit.bind(process)
const events = []
const timingRecords = []
const originalLog = console.log.bind(console)
mock.method(console, 'log', (...args) => {
  const line = args.join(' ')
  if (line.startsWith('[build-executor-timing] ')) timingRecords.push(JSON.parse(line.slice('[build-executor-timing] '.length)))
  originalLog(...args)
})
const starts = []
const delivered = []
const sent = []
const releases = []
let server
let healthHandler
let workerCallbacks
let releaseFetch
let fetchCount = 0
const fetching = new Promise(resolve => { releaseFetch = resolve })
const tick = () => new Promise(resolve => setImmediate(resolve))
const moduleAt = path => new URL(path, entry).href

process.env.TLDA_BUILD_EXECUTOR_TOKEN = 'shutdown-test'
process.env.TLDA_BUILD_EXECUTOR_ROOT = root
process.env.TLDA_BUILD_UTILITY_SMALL = '0'

mock.module('node:http', { namedExports: {
  createServer: handler => {
    healthHandler = handler
    return Object.assign(new EventEmitter(), { listen(...args) { args.at(-1)() } })
  },
} })
mock.module('ws', { namedExports: {
  WebSocketServer: class extends EventEmitter {
    constructor() { super(); this.clients = new Set(); server = this }
  },
} })
mock.module('node:child_process', { namedExports: {
  spawn: () => Object.assign(new EventEmitter(), {
    pid: 12345, exitCode: null, kill() { events.push('rsync-stop') },
  }),
  spawnSync: () => ({ status: 1 }),
} })
mock.module('proper-lockfile', { defaultExport: { lock: async () => {
  if (scenario === 'startup-timing') await new Promise(resolve => setTimeout(resolve, 35))
  return async () => {}
} } })
mock.module(moduleAt('../server/lib/build-info.mjs'), { namedExports: { readBuildInfo: () => ({ ok: false }) } })
mock.module(moduleAt('../server/lib/continuous-profiler.mjs'), { namedExports: {
  createContinuousProfiler: () => ({ start: async () => {} }),
} })
mock.module(moduleAt('../server/lib/build-executor-run.mjs'), { namedExports: {
  run: async (_command, args) => {
    if (['close-during-fetch', 'signal-during-fetch', 'overlap-preparation', 'priority-during-fetch'].includes(scenario)) await fetching
    if (args.includes('fetch')) {
      fetchCount++
      if (scenario === 'startup-timing') await new Promise(resolve => setTimeout(resolve, 35))
      if (scenario === 'fetch-timing-failure') throw new Error('fetch failed')
    }
    return 'commit'
  },
} })
mock.module(moduleAt('../server/lib/build-executor-cache.mjs'), { namedExports: {
  reconcileCache: () => ({ warm: false, reason: 'test' }), cacheFromInstanceAsync: async () => {},
} })
mock.module(moduleAt('../server/lib/build-executor-handoff.mjs'), { namedExports: {
  createHandoff: () => ({}), rsyncDaemonModuleConfig: () => '',
} })
mock.module(moduleAt('../server/lib/build-transport.mjs'), { namedExports: {
  createForkTransport: () => ({ async start(job, callbacks) {
    workerCallbacks = callbacks
    let cancelled = false
    const handle = { pid: starts.length + 1, cancel() {
      cancelled = true
      events.push(`cancel:${job.name}`)
      if (scenario === 'cancel-failure' && job.name === 'first') throw new Error('group cancellation refused')
    } }
    starts.push(handle)
    if (scenario === 'closed-at-spawn') close([...server.clients][0])
    callbacks.onSpawn?.(handle)
    if (cancelled) return handle
    if (callbacks.prepareJob) {
      try { job = await callbacks.prepareJob() }
      catch (error) {
        handle.cancel()
        setImmediate(() => callbacks.onExit(1, 'SIGTERM', ''))
        throw error
      }
      if (cancelled) return handle
    }
    delivered.push(job)
    if (scenario === 'startup-timing') {
      const receivedAt = new Date().toISOString()
      const receivedClock = process.hrtime.bigint().toString()
      // Receipt is distinct from when the executor observes it.
      setTimeout(() => callbacks.onMessage({ t: 'build-received', receivedAt, receivedClock }, {}), 35)
    }
    if (scenario === 'signal-during-spawn' || scenario === 'close-during-spawn') {
      await new Promise(resolve => releases.push(resolve))
    }
    return handle
  } }),
} })
mock.method(process, 'exit', code => events.push(`exit:${code}`))

function socket(name) {
  const connection = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send(body) { sent.push(JSON.parse(body)) } })
  server.clients.add(connection)
  server.emit('connection', connection)
  connection.emit('message', JSON.stringify({ t: 'job', version: EXECUTOR_PROTOCOL_VERSION,
    job: { name, sourceRevision: 'source', project: {}, git: { url: 'http://example.invalid' } },
  }))
  return connection
}
function close(connection) {
  connection.readyState = 3
  server.clients.delete(connection)
  connection.emit('close')
}
async function settle() { for (let i = 0; i < 12; i++) await tick() }

try {
  await import(entry.href)
  const first = socket('first')
  if (['startup-timing', 'fetch-timing-failure', 'legacy-worker-timing'].includes(scenario)) {
    const deadline = Date.now() + 2000
    while (timingRecords.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
      if (scenario === 'legacy-worker-timing' && workerCallbacks) workerCallbacks.onExit(0)
    }
    assert.equal(timingRecords.length, 1, 'one startup record, including failure/old worker')
    const record = timingRecords[0]
    assert.equal(record.project, 'first')
    assert.equal(record.sourceRevision, 'source')
    assert.equal(Number.isFinite(Date.parse(record.receivedAt)), true)
    const o = record.offsetsMs
    assert.equal(o.jobReceipt, 0)
    if (scenario === 'startup-timing') {
      assert.equal(record.outcome, 'worker-received')
      assert.equal(fetchCount, 3, 'the fetch sequence: refs and revision into the object pool, then the workspace refs from it')
      assert.ok(o.fetchLockAcquired - o.fetchLockStart >= 30, 'positive lock-wait control')
      assert.ok(o.refsFetchEnd - o.refsFetchStart >= 30, 'positive first-fetch control')
      assert.ok(o.revisionFetchEnd - o.revisionFetchStart >= 30, 'positive second-fetch control')
      assert.ok(o.workerReceiptObserved - o.workerReceipt >= 30, 'IPC observation is not worker receipt')
      assert.ok(o.workerReceipt >= o.forked)
      assert.ok(o.forkTransportReturned >= o.forked)
      assert.equal(Number.isFinite(Date.parse(record.workerReceivedAt)), true)
      workerCallbacks.onExit(0)
    } else if (scenario === 'fetch-timing-failure') {
      assert.equal(record.outcome, 'preparation-error')
      assert.ok(o.refsFetchStart >= o.cacheReconcileEnd)
      assert.equal(o.refsFetchEnd, null)
      assert.equal(o.revisionFetchStart, null)
      assert.ok(o.forkStart <= o.refsFetchStart)
      assert.equal(starts.length, 1)
      assert.equal(delivered.length, 0, 'failed preparation never delivers a build')
      assert.ok(events.includes('cancel:first'), 'failed preparation reaps the warming child')
    } else {
      assert.equal(record.outcome, 'worker-exited-without-receipt')
      assert.equal(o.workerReceipt, null)
      assert.equal(record.workerReceivedAt, null)
    }
    close(first)
    await settle()
    assert.equal(timingRecords.length, 1, 'exit and socket close must not duplicate the record')
    if (scenario === 'fetch-timing-failure') assert.equal(sent.filter(m => m.t === 'exit').length, 1)
  } else if (scenario === 'health-ownership') {
    const health = async () => {
      let result
      await healthHandler({ url: '/health' }, { writeHead() {}, end(body) { result = JSON.parse(body) } })
      return result
    }
    const preparing = await health()
    assert.equal(preparing.pid, process.pid)
    assert.equal(preparing.jobs[0].project, 'first')
    await settle()
    assert.equal((await health()).jobs[0].workerPid, starts[0].pid)
    workerCallbacks.onExit(0)
    assert.deepEqual((await health()).jobs, [])
  } else if (['close-during-fetch', 'signal-during-fetch', 'overlap-preparation', 'priority-during-fetch'].includes(scenario)) {
    await tick()
    assert.equal(starts.length, 1, 'the fresh worker starts while preparation is blocked')
    assert.equal(delivered.length, 0, 'preparation gates all build messages')
    if (scenario === 'close-during-fetch') close(first)
    if (scenario === 'signal-during-fetch') process.emit('SIGTERM')
    if (scenario === 'priority-during-fetch') {
      first.emit('message', JSON.stringify({ t: 'setPriority', value: 5, id: 'promotion' }))
    }
    releaseFetch()
    await settle()
    assert.equal(starts.length, 1, 'one fresh worker, never a replacement pool')
    if (['close-during-fetch', 'signal-during-fetch'].includes(scenario)) {
      assert.equal(delivered.length, 0, 'a cancelled preparation never starts rendering')
      assert.ok(events.includes('cancel:first'))
    } else {
      assert.equal(delivered.length, 1)
      assert.equal(fetchCount, 3, 'both server fetches and the workspace ref fetch complete before delivery')
      if (scenario === 'priority-during-fetch') assert.equal(delivered[0].osPriority, 5)
    }
  } else {
    await settle()
    assert.equal(starts.length, 1, 'positive control: first worker spawned')
    if (scenario === 'close-during-spawn' || scenario === 'closed-at-spawn') {
      if (scenario === 'close-during-spawn') close(first)
      for (const release of releases) release()
      await settle()
      assert.ok(events.includes('cancel:first'), 'socket close must cancel the pending spawn')
    } else {
      socket('second')
      await settle()
      assert.equal(starts.length, 2, 'positive control: both workers spawned')
      const signal = scenario === 'SIGINT' ? 'SIGINT' : 'SIGTERM'
      process.emit(signal)
      const exitCode = scenario === 'cancel-failure' ? 1 : signal === 'SIGINT' ? 130 : 143
      assert.deepEqual(events.slice(0, 4), ['cancel:first', 'cancel:second', 'rsync-stop', `exit:${exitCode}`],
        'all active groups must be cancelled before executor exit')
      socket('after-shutdown')
      await settle()
      assert.equal(starts.length, 2, 'shutdown must refuse new work')
      for (const release of releases) release()
      await settle()
    }
  }
  console.log(`PASS ${scenario}`)
  rmSync(root, { recursive: true, force: true })
  originalExit(0)
} catch (error) {
  console.error(error)
  rmSync(root, { recursive: true, force: true })
  originalExit(1)
}
