import assert from 'node:assert/strict'
import { reasonWithStack } from './child-output.mjs'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createBuildQueue } from './build-queue.mjs'
import { BuildQueueStore } from './build-queue-store.mjs'
import { closeProjectStore, createProject, extractBuildErrors, initProjectStore, readProject, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { createDispatcherWithOptions } from './build-dispatch.mjs'

// A worker that dies without running its own catch — SIGKILL, the OOM killer,
// its parent going away — records nothing itself. `onExit` settles the queue
// row, and before this was wired that was ALL that happened: the project kept
// the `building` that build-runner set at start, and no log was written. A live
// box showed exactly that for six days.
//
// This drives the real queue with a transport whose worker exits non-zero
// without sending anything, so the disposition path is reached the way it is in
// production rather than by calling the hook directly. Calling recordDisposition
// itself would prove the function and not the wiring, and the wiring is what was
// missing — nothing had ever supplied this hook.
function exitingTransport(code = 137) {
  return {
    start(_job, { onExit }) {
      setImmediate(() => onExit(code))
      return { cancel() {} }
    },
  }
}

async function settledProjectAfterWorkerDeath(root, name) {
  const dispatcher = createDispatcherWithOptions(exitingTransport(), {
    store: new BuildQueueStore(':memory:'),
  })
  await dispatcher.admitBuild(name, { revision: 'r1', daemonId: 'd1', branch: 'main' })
  // Let onExit -> settle -> recordDisposition run to completion.
  for (let i = 0; i < 50 && (await readProject(name))?.buildStatus === 'building'; i++) {
    await new Promise(r => setTimeout(r, 20))
  }
  return readProject(name)
}

test('a worker that dies without recording leaves the project failed, with a readable reason', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'doc', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  // The state build-runner leaves when it starts a build, which is where a
  // killed worker abandons the project.
  const { updateProject } = await import('./project-store.mjs')
  await updateProject('doc', { buildStatus: 'building' })

  const project = await settledProjectAfterWorkerDeath(root, 'doc')

  assert.notEqual(project.buildStatus, 'building', 'a dead worker must not leave the project reading as building')
  assert.equal(project.buildStatus, 'error')

  // The API overlays buildStatus from the source-revision lifecycle, not from
  // the project record above. A pre-worker failure (no worker RPC ever arrives)
  // must still record a terminal build phase, or the row reads `building`
  // forever despite the failed queue row.
  const lifecycle = await sourceLifecycleStore('doc')
  const durable = projectRevisionStatus(lifecycle.listRevisionLifecycles('doc'))
  assert.equal(durable.sourceRevision, 'r1')
  assert.equal(durable.status, 'error')
  assert.equal(durable.phase, 'build')

  // And the reason has to be READABLE by the thing that reports it, not merely
  // written somewhere: this is the command that said "left no log".
  assert.ok(existsSync(join(root, 'doc', 'build.log')), 'the disposition must leave a log')
  const reported = await extractBuildErrors('doc')
  assert.equal(reported.logMissing, false, 'the reader must not report the log as missing')
  assert.ok(reported.errors.length > 0, 'the reader must surface a reason')
  assert.match(readFileSync(join(root, 'doc', 'build.log'), 'utf8'), /exited with code 137/)
})

test('a worker diagnostic survives onExit failed-disposition fallback', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-diagnostic-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'doc', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const diagnostic = 'staging failed\nError: staging failed\n    at build-dispatch.mjs:213:13'
  const transport = {
    start(_job, { onMessage, onExit }) {
      setImmediate(() => {
        onMessage({
          t: 'rpc', id: 1, m: 'publishBuildDiagnostics',
          a: ['doc', null, diagnostic],
        }, {
          send(reply) {
            assert.equal(reply.ok, true)
            onMessage({
              t: 'done', ok: false, error: 'staging failed',
              errorStack: 'Error: staging failed\n    at build-dispatch.mjs:213:13',
            })
            void onExit(1)
          },
        })
      })
      return { cancel() {} }
    },
  }
  const dispatcher = createDispatcherWithOptions(transport, {
    store: new BuildQueueStore(':memory:'),
  })
  await dispatcher.admitBuild('doc', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  for (let i = 0; i < 50 && dispatcher.inspect().running.length; i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }

  const log = readFileSync(join(root, 'doc', 'build.log'), 'utf8')
  assert.match(log, /build-dispatch\.mjs:213:13/,
    'onExit must not replace a worker-published stack with its message-only fallback')
  assert.equal(dispatcher.store.get('doc', 'r1')?.terminal_reason, 'staging failed',
    'the public queue failure message must remain unchanged')
})

// The guard, and it is the half that could do damage. A row settles to `killed`
// for `superseded`, `needs-rebase` and `cancelled` — a newer revision replacing
// this build is not a build that went wrong. If this ever goes red, the test
// above is passing because the code marks projects broken indiscriminately.
test('a superseded or cancelled build does not mark the project broken', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-killed-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'doc', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })

  const settled = []
  const queue = createBuildQueue({
    transport: exitingTransport(0),
    getProjectsDir: () => root,
    store: new BuildQueueStore(':memory:'),
    recordDisposition: async (job, state, result) => { settled.push({ state, result }) },
  })
  await queue.admitBuild('doc', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await queue.killBuild('doc')
  await new Promise(r => setTimeout(r, 100))

  // Whatever else it does, a cancellation must never arrive as `failed`, which
  // is the only state the recorder acts on.
  for (const s of settled) {
    assert.notEqual(s.state, 'failed', `a cancelled build settled as ${s.state}, which must not be failed`)
  }
  assert.equal((await readProject('doc')).buildStatus, 'none', 'a cancelled build must not change the project status')
})

test('a non-descendant proposal is refused at admission without starting, and the refusal is recorded', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-refused-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'doc', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  const lifecycle = await sourceLifecycleStore('doc')
  const git = await lifecycle.gitRepository()
  const base = await git.acceptRevision({ project: 'doc', files: [{ path: 'main.md', content: 'base' }], message: 'base' })
  const winner = await git.acceptRevision({ project: 'doc', parent: base, files: [{ path: 'main.md', content: 'winner' }], message: 'winner' })
  await git.advanceHead('doc', winner, null)
  const stale = await git.acceptRevision({ project: 'doc', parent: base, files: [{ path: 'main.md', content: 'stale' }], message: 'stale' })

  const started = []
  const dispatcher = createDispatcherWithOptions({
    start(job) { started.push(job.sourceRevision); return { cancel() {} } },
  }, { store: new BuildQueueStore(':memory:') })
  const row = await dispatcher.admitBuild('doc', { revision: stale, daemonId: 'd1', branch: 'main' })
  assert.equal(row.state, 'killed')
  assert.equal(row.terminal_reason, 'needs-rebase')
  assert.deepEqual(started, [], 'a refused proposal must never start a worker')

  const journal = lifecycle.listRevisionLifecycles('doc')
  const refused = projectRevisionStatus(journal.filter(item => item.sourceRevision === stale))
  assert.equal(refused.status, 'superseded', 'read from the killed queue row')
  assert.equal(refused.build.result.ok, false)
  assert.match(refused.build.result.reason, /not an ancestor/)
  assert.equal(projectRevisionStatus(journal).status, 'superseded')
  assert.equal((await readProject('doc')).buildStatus, 'none', 'a refused proposal must not mark the project broken — or building')
})

test('a job that stops being a descendant while queued never starts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-stale-start-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'doc', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  const lifecycle = await sourceLifecycleStore('doc')
  const git = await lifecycle.gitRepository()
  const base = await git.acceptRevision({ project: 'doc', files: [{ path: 'main.md', content: 'base' }], message: 'base' })
  await git.advanceHead('doc', base, null)
  const blocker = await git.acceptRevision({ project: 'doc', parent: base, files: [{ path: 'main.md', content: 'blocker' }], message: 'blocker' })
  const stale = await git.acceptRevision({ project: 'doc', parent: base, files: [{ path: 'main.md', content: 'stale' }], message: 'stale' })

  const runs = []
  const dispatcher = createDispatcherWithOptions({
    start(job, handlers) { const run = { job, handlers }; runs.push(run); return { cancel() {} } },
  }, { store: new BuildQueueStore(':memory:'), maxConcurrency: 1 })
  await dispatcher.admitBuild('doc', { revision: blocker, daemonId: 'd1', branch: 'main' })
  await dispatcher.admitBuild('doc', { revision: stale, daemonId: 'd1', branch: 'main' })
  assert.deepEqual(runs.map(run => run.job.sourceRevision), [blocker])
  // The head moved without the queue being told: the crash window between a
  // head advance and its notification, or a restart re-queueing a running row.
  await git.advanceHead('doc', blocker, base)
  await runs[0].handlers.onExit(0)
  assert.deepEqual(runs.map(run => run.job.sourceRevision), [blocker])

  const row = dispatcher.store.get('doc', stale)
  assert.equal(row.state, 'killed')
  assert.equal(row.terminal_reason, 'needs-rebase')
  const journal = lifecycle.listRevisionLifecycles('doc')
  const refused = projectRevisionStatus(journal.filter(item => item.sourceRevision === stale))
  assert.equal(refused.status, 'superseded', 'read from the killed queue row')
  assert.match(refused.build.result.reason, /not an ancestor/)
  assert.equal(projectRevisionStatus(journal).status, 'superseded')
  assert.equal((await readProject('doc')).buildStatus, 'none')
})

// A worker that published its full log must survive settle: the settle
// fallback re-writing the same diagnostic destroyed the carried streams.
//
// Settle completion is awaited through the transport's own onExit promise —
// polling running.length exits when the row clears, which precedes
// recordDisposition's log write and reads pre-settle bytes.
function exitTransport(run) {
  let exited = null
  return {
    start(_job, handlers) {
      setImmediate(() => { exited = run(handlers) })
      return { cancel() {} }
    },
    waitExited: async () => {
      for (let i = 0; i < 100 && !exited; i++) await new Promise(r => setTimeout(r, 20))
      await exited
    },
  }
}

async function settleFailedAttempt({ root, transport }) {
  await initProjectStore(root)
  createProject({ name: 'doc', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const dispatcher = createDispatcherWithOptions(transport, {
    store: new BuildQueueStore(':memory:'),
  })
  await dispatcher.admitBuild('doc', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await transport.waitExited()
}

test('settle preserves a worker-published full log without duplicating the diagnostic', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-keep-'))
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  const instance = mkdtempSync(join(tmpdir(), 'tlda-disposition-instance-'))
  t.after(() => rmSync(instance, { recursive: true, force: true }))
  writeFileSync(join(instance, 'build.log'),
    '[build] render failed\n[build] full stderr:\nRAW-STREAM-MARKER-7f3a\n')
  const stack = 'Error: render failed\n    at fake-render.mjs:1:1'
  let publishReply = null
  const transport = exitTransport(({ onMessage, onExit }) => new Promise(resolve => {
    onMessage({
      t: 'rpc', id: 1, m: 'publishBuildDiagnostics',
      a: ['doc', instance, reasonWithStack('render failed', stack)],
    }, {
      send(reply) {
        publishReply = reply
        // The worker derives this from the RPC return it just received;
        // the done envelope carries it to settle.
        const wrote = reply?.result?.wrote ?? null
        onMessage({
          t: 'done', ok: false, error: 'render failed', errorStack: stack,
          diagnostics: wrote ? { wrote } : null,
        })
        resolve(onExit(1))
      },
    })
  }))
  await settleFailedAttempt({ root, transport })

  assert.equal(publishReply?.result?.wrote, 'build.log')
  const log = readFileSync(join(root, 'doc', 'build.log'), 'utf8')
  assert.ok(log.includes('RAW-STREAM-MARKER-7f3a'),
    'settle must not destroy the worker-published full streams')
  assert.equal(log.split('at fake-render.mjs:1:1').length - 1, 1,
    'settle must not duplicate a diagnostic the worker already appended')
  assert.equal((await readProject('doc')).buildStatus, 'error')
})

test('a pre-worker failure replaces a stale prior log', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-stale-'))
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  await initProjectStore(root)
  createProject({ name: 'doc', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  writeFileSync(join(root, 'doc', 'build.log'), '[build] older failure\nSTALE-MARKER-9c1e\n')
  const transport = exitTransport(({ onExit }) => onExit(1))
  const dispatcher = createDispatcherWithOptions(transport, {
    store: new BuildQueueStore(':memory:'),
  })
  await dispatcher.admitBuild('doc', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await transport.waitExited()

  const log = readFileSync(join(root, 'doc', 'build.log'), 'utf8')
  assert.ok(!log.includes('STALE-MARKER-9c1e'), 'a pre-worker failure must replace stale diagnostics')
  assert.match(log, /exited with code 1/, 'the fresh reason must be recorded')
})

test('a failed result with no prior log still records the reason', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-missing-'))
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  const transport = exitTransport(({ onMessage, onExit }) => {
    onMessage({ t: 'done', ok: false, error: 'render failed', diagnostics: null })
    return onExit(1)
  })
  await settleFailedAttempt({ root, transport })

  const log = readFileSync(join(root, 'doc', 'build.log'), 'utf8')
  assert.match(log, /render failed/, 'a failed publication must still record the current reason')
})

test('an identical stale log with a failed publication is replaced, not kept', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-identical-'))
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  await initProjectStore(root)
  createProject({ name: 'doc', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  // Byte-identical to what this attempt's failure would write — text alone
  // cannot tell it from this attempt's publication, so only the missing
  // acknowledgment may authorize the replacement.
  const stack = 'Error: render failed\n    at fake-render.mjs:1:1'
  writeFileSync(join(root, 'doc', 'build.log'), `[build] ${reasonWithStack('render failed', stack)}\n`)
  const seededAt = Date.now() - 60000
  utimesSync(join(root, 'doc', 'build.log'), seededAt / 1000, seededAt / 1000)
  const transport = exitTransport(({ onMessage, onExit }) => {
    onMessage({
      t: 'done', ok: false, error: 'render failed', errorStack: stack,
      diagnostics: null,
    })
    return onExit(1)
  })
  const dispatcher = createDispatcherWithOptions(transport, {
    store: new BuildQueueStore(':memory:'),
  })
  await dispatcher.admitBuild('doc', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await transport.waitExited()

  const path = join(root, 'doc', 'build.log')
  assert.ok(statSync(path).mtimeMs > seededAt, 'a failed publication must replace the stale file')
  assert.match(readFileSync(path, 'utf8'), /render failed/)
})

test('settle appends later failure detail to a published log without replacing its streams', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-disposition-later-'))
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  const instance = mkdtempSync(join(tmpdir(), 'tlda-disposition-instance-'))
  t.after(() => rmSync(instance, { recursive: true, force: true }))
  const stack = 'Error: render failed\n    at fake-render.mjs:1:1'
  writeFileSync(join(instance, 'build.log'),
    '[build] render failed\n[build] full stderr:\nRAW-STREAM-MARKER-4b8d\n')
  // The worker published with the original message, then a later report RPC
  // failed and grew it — the done envelope carries the grown message with
  // the publication acknowledgment, exactly as failBuild sends it.
  const grown = 'render failed; report RPC failed: parent unreachable'
  const transport = exitTransport(({ onMessage, onExit }) => new Promise(resolve => {
    onMessage({
      t: 'rpc', id: 1, m: 'publishBuildDiagnostics',
      a: ['doc', instance, reasonWithStack('render failed', stack)],
    }, {
      send(reply) {
        const wrote = reply?.result?.wrote ?? null
        onMessage({
          t: 'done', ok: false, error: grown, errorStack: stack,
          diagnostics: wrote ? { wrote } : null,
        })
        resolve(onExit(1))
      },
    })
  }))
  await settleFailedAttempt({ root, transport })

  const log = readFileSync(join(root, 'doc', 'build.log'), 'utf8')
  assert.ok(log.includes('RAW-STREAM-MARKER-4b8d'),
    'later detail must not replace the published streams')
  assert.ok(log.includes('report RPC failed: parent unreachable'),
    'settle must append failure detail that arrived after publication')
  assert.ok(log.includes('[build] render failed\n'),
    'the worker-published diagnostic must stand')
})
