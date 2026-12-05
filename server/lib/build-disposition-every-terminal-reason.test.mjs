import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BuildQueueStore } from './build-queue-store.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { acceptedRevisionBuildStatus, createDispatcherWithOptions } from './build-dispatch.mjs'

// EVERY terminal state and reason has to end `building`. A settled queue row
// whose revision keeps the `pending` its admission wrote read `building` for a
// build that would never run again; three commits (8e5227087, 56793d1c8,
// 764e74c46) each closed one terminal path by recording a phase and left the
// next open. The status now reads a pending build through its queue
// submission, so the test runs over the whole set of terminal dispositions.
const settleTick = () => new Promise(resolve => setTimeout(resolve, 60))
const statusOf = async name => projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))

function harness(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const queueStore = new BuildQueueStore(':memory:')
  const workers = {}
  t.after(async () => {
    await closeProjectStore()
    queueStore.close()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    queueStore,
    worker: name => workers[name],
    async start(projects = ['paper']) {
      await initProjectStore(root)
      for (const name of projects) createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
      return createDispatcherWithOptions({
        start(job, handlers) { workers[job.name] = handlers; return { cancel() {} } },
      }, { store: queueStore, maxConcurrency: 1 })
    },
  }
}

test('a build cancelled through killBuild leaves a disposition, not a pending revision', async t => {
  const h = harness(t, 'tlda-disposition-cancelled-')
  const dispatcher = await h.start()
  // Two revisions, one execution slot: the first runs, the second waits
  // pending. `killBuild` settles the pending one as killed/cancelled, which is
  // the path that wrote nothing.
  await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settleTick()
  await dispatcher.admitBuild('paper', { revision: 'r2', daemonId: 'd1', branch: 'main' })
  await settleTick()
  assert.equal(h.queueStore.get('paper', 'r2').state, 'pending', 'r2 is waiting for the slot')

  await dispatcher.killBuild('paper')
  await settleTick()

  const row = h.queueStore.get('paper', 'r2')
  assert.equal(row.state, 'killed')
  assert.equal(row.terminal_reason, 'cancelled')
  const lifecycle = await sourceLifecycleStore('paper')
  const r2 = lifecycle.listRevisionLifecycles('paper').find(entry => entry.sourceRevision === 'r2')
  assert.ok(r2, 'the revision has a lifecycle row')
  // The status reads the settled queue row; the journal is not rewritten.
  assert.equal(r2.build.state, 'pending')
  assert.equal(projectRevisionStatus([r2]).status, 'cancelled', 'a cancelled build does not read building')
})

test('a single revision cancelled through killRevision leaves a disposition', async t => {
  const h = harness(t, 'tlda-disposition-kill-revision-')
  const dispatcher = await h.start()
  await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settleTick()
  await dispatcher.admitBuild('paper', { revision: 'r2', daemonId: 'd1', branch: 'main' })
  await settleTick()

  assert.equal(await dispatcher.killRevision('paper', 'r2', 'the author withdrew it'), true)
  await settleTick()

  const lifecycle = await sourceLifecycleStore('paper')
  const r2 = lifecycle.listRevisionLifecycles('paper').find(entry => entry.sourceRevision === 'r2')
  const status = projectRevisionStatus([r2])
  assert.equal(status.status, 'cancelled')
  // The reason is the point: a status saying only that it stopped leaves the
  // next reader where the four hours in `recordNotPublished`'s comment started.
  assert.match(JSON.stringify(status.build.result), /the author withdrew it/)
})

// The failed path already worked; asserted here so the restructure that closes
// the cancelled gap cannot regress it. The `superseded` disposition has its own
// coverage in `build-queue-spec.test.mjs` ("an admission-time refusal is
// reported as a disposition, not just a row", and the kill-then-thin case), and
// it needs real commit ancestry to drive, which this harness's bare repository
// does not have -- so it is not re-staged badly here.
test('a failed build keeps the disposition it already recorded', async t => {
  const h = harness(t, 'tlda-disposition-kept-')
  const dispatcher = await h.start()

  await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settleTick()
  await h.worker('paper').onExit(8, null, 'latex died')
  await settleTick()

  const failed = await statusOf('paper')
  assert.equal(failed.build.state, 'build_failed')
  assert.equal(failed.status, 'error')
  assert.match(JSON.stringify(failed.build.result), /latex died/, 'with its reason, not just the fact')
})

test('a completed row whose worker never recorded its result does not stay pending', async t => {
  const h = harness(t, 'tlda-disposition-silent-complete-')
  const dispatcher = await h.start()
  await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settleTick()
  // The worker exits zero without ever sending `recordBuildResult` -- killed
  // after its render and before its RPC, which is the shape that leaves a
  // `complete` row beside a `pending` revision. The worker's own record is
  // normally the one that counts, and when it exists it must stand; when it
  // never arrived, something has to say what happened.
  await h.worker('paper').onExit(0, null, '')
  await settleTick()

  const row = h.queueStore.get('paper', 'r1')
  assert.equal(row.state, 'complete')
  const after = await statusOf('paper')
  assert.notEqual(after.build.state, 'pending', 'a settled row must not leave the revision reading building')
  assert.notEqual(after.status, 'building')
})

test('errors --wait ends on a build that finished without reporting', async t => {
  // The wait read only the stored phase, and the record that used to end it
  // here was the silent-completion record, now gone (trust review, task
  // fleet:dfb4-mwc2n2no): without the queue's reading it waits for good.
  const h = harness(t, 'tlda-disposition-silent-wait-')
  const dispatcher = await h.start()
  const revision = 'a'.repeat(40)
  const admitted = await dispatcher.admitBuild('paper', { revision, daemonId: 'd1', branch: 'main' })
  await settleTick()
  await h.worker('paper').onExit(0, null, '')
  await settleTick()
  const outcome = await acceptedRevisionBuildStatus('paper', revision, admitted.id, dispatcher)
  assert.equal(outcome.terminal, true, 'the wait ends')
  assert.equal(outcome.ok, true)
  assert.equal(outcome.build.state, 'built')
})

test('a worker that did record its result keeps that record', async t => {
  const h = harness(t, 'tlda-disposition-worker-record-')
  const dispatcher = await h.start()
  await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settleTick()
  // What the worker's `recordBuildResult` RPC lands: a revision that rendered
  // nothing is `not_required`, which is NOT `built`, and a disposition written
  // over it would turn an honest "nothing to render" into a claim that
  // something was.
  const lifecycle = await sourceLifecycleStore('paper')
  lifecycle.recordRevisionPhase('paper', 'r1', 'build', 'not_required', { ok: true })
  await h.worker('paper').onExit(0, null, '')
  await settleTick()

  const after = await statusOf('paper')
  assert.equal(after.build.state, 'not_required', 'the worker\'s own record stands')
  assert.equal(after.status, 'not_required')
})
