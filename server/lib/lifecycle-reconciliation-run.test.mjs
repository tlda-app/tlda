import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BuildQueueStore } from './build-queue-store.mjs'
import { closeProjectStore, createProject, getProjectsDir, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { createDispatcherWithOptions, reconcileStrandedLifecycles } from './build-dispatch.mjs'

const settle = () => new Promise(resolve => setTimeout(resolve, 60))
const statusOf = async name => projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))

/**
 * Strand a revision exactly as the defect did.
 *
 * Settle a real attempt, perform the pre-`eb0d59e13` retry against the queue
 * store (which is what left the journal's `acceptSeq` behind the new row id),
 * then record an admission at the new id -- the call the duplicate branch used
 * to make. That is the write that cleared the disposition and deleted the
 * `version` record, so the state under test is produced by the mechanism that
 * produced it in the field rather than assembled by hand.
 */
async function strandOneRevision(dispatcher, queueStore, worker, { project = 'paper', revision = 'r1', exitCode = 8 } = {}) {
  const first = await dispatcher.admitBuild(project, { revision, daemonId: 'd1', branch: 'main' })
  await settle()
  await worker(project).onExit(exitCode, null, 'the attempt ended')
  const terminalState = exitCode === 0 ? 'complete' : 'failed'
  if (exitCode === 0) {
    const lifecycle = await sourceLifecycleStore(project)
    lifecycle.recordRevisionPhase(project, revision, 'build', 'built')
    lifecycle.recordRevisionPhase(project, revision, 'version', 'versioned', { ok: true, shadowVersion: 'abc1234' })
    queueStore.settle(first.id, 'complete', null)
  }
  queueStore.removeTerminalRevision(project, revision)
  const retried = queueStore.admit({
    project, revision, daemonId: 'd1', branch: 'main', kind: 'build',
    fractionalPriority: 0.5, state: terminalState, reason: exitCode === 0 ? null : 'the attempt ended',
  }).row
  assert.ok(retried.id > first.id)
  const lifecycle = await sourceLifecycleStore(project)
  lifecycle.recordRevisionAdmission(project, revision, retried.id)
  assert.equal((await statusOf(project)).status, 'building', 'the revision is now stranded at pending')
  return retried
}

function harness(t, prefix, projects = ['paper']) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const evidenceDir = mkdtempSync(join(tmpdir(), `${prefix}evidence-`))
  const queueStore = new BuildQueueStore(':memory:')
  const workers = {}
  t.after(async () => {
    await closeProjectStore()
    queueStore.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(evidenceDir, { recursive: true, force: true })
  })
  return {
    root,
    evidenceDir,
    queueStore,
    worker: (name = 'paper') => workers[name],
    async start() {
      await initProjectStore(root)
      for (const name of projects) createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
      return createDispatcherWithOptions({
        start(job, handlers) { workers[job.name] = handlers; return { cancel() {} } },
      }, { store: queueStore })
    },
  }
}

test('the dry run reports the restoration and writes nothing', async t => {
  const h = harness(t, 'tlda-reconcile-dry-')
  const dispatcher = await h.start()
  await strandOneRevision(dispatcher, h.queueStore, h.worker)

  const result = await reconcileStrandedLifecycles({ apply: false, queue: dispatcher })

  assert.equal(result.ok, true)
  assert.equal(result.applied, false)
  assert.equal(result.summary.writes, 1)
  assert.deepEqual(result.writes.map(write => [write.project, write.revision, write.from, write.to]),
    [['paper', 'r1', 'pending', 'build_failed']])
  assert.equal((await statusOf('paper')).status, 'building', 'the dry run changed nothing')
  assert.equal(result.beforeStatePath, undefined, 'and recorded no before-state, having written nothing')
})

test('applying restores the terminal state from the queue row and records the before-state first', async t => {
  const h = harness(t, 'tlda-reconcile-apply-')
  const dispatcher = await h.start()
  const retried = await strandOneRevision(dispatcher, h.queueStore, h.worker)

  const result = await reconcileStrandedLifecycles({ apply: true, evidenceDir: h.evidenceDir, queue: dispatcher })

  assert.equal(result.ok, true)
  assert.equal(result.applied, true)
  assert.equal(result.summary.writes, 1)
  assert.equal(result.summary.failed, 0)

  const after = await statusOf('paper')
  assert.equal(after.status, 'error', 'the revision reports its real terminal state, not building')
  assert.equal(after.build.state, 'build_failed')
  assert.equal(after.build.result.restoredFrom, 'build-queue-row')
  assert.equal(after.build.result.queueRowState, 'failed')
  assert.equal(after.acceptSeq, retried.id, 'acceptSeq is left exactly as it was')

  assert.ok(existsSync(result.beforeStatePath), 'the before-state file exists')
  const before = JSON.parse(readFileSync(result.beforeStatePath, 'utf8'))
  assert.equal(before.plannedWrites, 1)
  assert.equal(before.projects.paper[0].build.state, 'pending', 'and it holds the state as it was before the write')
})

test('a completed revision is restored to built, and its lost version record is not invented', async t => {
  const h = harness(t, 'tlda-reconcile-complete-')
  const dispatcher = await h.start()
  await strandOneRevision(dispatcher, h.queueStore, h.worker, { exitCode: 0 })

  const result = await reconcileStrandedLifecycles({ apply: true, evidenceDir: h.evidenceDir, queue: dispatcher })

  assert.equal(result.summary.writes, 1)
  assert.equal(result.summary.inferred, 1, 'restoring built from a complete row is an inference and is counted as one')
  const after = await statusOf('paper')
  assert.equal(after.status, 'success', 'the project reads success again')
  assert.equal(after.build.state, 'built')
  assert.equal(after.version, undefined, 'the deleted version record is not fabricated')
})

test('applying without an evidence directory is refused', async t => {
  const h = harness(t, 'tlda-reconcile-refuse-')
  const dispatcher = await h.start()
  await strandOneRevision(dispatcher, h.queueStore, h.worker)

  await assert.rejects(
    () => reconcileStrandedLifecycles({ apply: true, queue: dispatcher }),
    /requires evidenceDir/,
  )
  assert.equal((await statusOf('paper')).status, 'building', 'and nothing was written')
})

test('a revision that settled honestly between the plan and the write is left alone', async t => {
  const h = harness(t, 'tlda-reconcile-raced-')
  const dispatcher = await h.start()
  await strandOneRevision(dispatcher, h.queueStore, h.worker)
  const lifecycle = await sourceLifecycleStore('paper')

  // A real build settles this revision after the plan is read. Simulated by
  // recording the phase a worker would record, then applying a plan built
  // before it: the re-read under the hold must prefer the honest record.
  const planned = await reconcileStrandedLifecycles({ apply: false, queue: dispatcher })
  assert.equal(planned.summary.writes, 1)
  lifecycle.recordRevisionPhase('paper', 'r1', 'build', 'built', { ok: true })

  const result = await reconcileStrandedLifecycles({ apply: true, evidenceDir: h.evidenceDir, queue: dispatcher })
  assert.equal(result.summary.writes, 0, 'nothing is written over the settled record')
  const after = await statusOf('paper')
  assert.equal(after.build.state, 'built')
  assert.equal(after.build.result.restoredFrom, undefined, 'the worker\'s own record stands')
})

// A read that stalls a build is an outage even though it writes nothing.
// `transition` is one global chain and `drain()` runs through it, so anything
// holding it stops builds from starting. The plan must not take it; the write
// must. Both halves are asserted, because dropping the hold from the write
// would be the opposite defect.
test('the plan takes no admission hold, and the write does', async t => {
  const h = harness(t, 'tlda-reconcile-hold-')
  const dispatcher = await h.start()
  await strandOneRevision(dispatcher, h.queueStore, h.worker)

  // `serializeAdmissions` is the queue's own accessor for that chain, and it is
  // what `withBuildAdmissionsHeld` calls. Counting its uses measures the hold
  // directly rather than inferring it from timing.
  const realSerialize = dispatcher.serializeAdmissions
  let holds = 0
  dispatcher.serializeAdmissions = operation => { holds += 1; return realSerialize(operation) }
  t.after(() => { dispatcher.serializeAdmissions = realSerialize })

  await reconcileStrandedLifecycles({ apply: false, queue: dispatcher })
  assert.equal(holds, 0, 'a dry run must not hold the admission chain even once')

  await reconcileStrandedLifecycles({ apply: true, evidenceDir: h.evidenceDir, queue: dispatcher })
  assert.ok(holds > 0, 'the write re-reads and records under the hold')
})

// A dry run's own report is the claim under test, so it cannot also be the
// evidence. The journal file on disk is.
test('a dry run leaves the journal byte-for-byte identical', async t => {
  const h = harness(t, 'tlda-reconcile-bytes-')
  const dispatcher = await h.start()
  await strandOneRevision(dispatcher, h.queueStore, h.worker)

  const journal = join(getProjectsDir(), 'paper', '.source-lifecycle', 'operations.json')
  assert.ok(existsSync(journal), `the journal exists at ${journal}`)
  const before = readFileSync(journal)

  const result = await reconcileStrandedLifecycles({ apply: false, queue: dispatcher })
  assert.equal(result.summary.writes, 1, 'the dry run did plan a write, so this is not a vacuous pass')

  assert.deepEqual(readFileSync(journal), before, 'the journal bytes are unchanged by a dry run')
  // Positive control: the same comparison must be able to fail. Applying moves
  // the bytes, which proves the check above measures the file rather than
  // nothing.
  await reconcileStrandedLifecycles({ apply: true, evidenceDir: h.evidenceDir, queue: dispatcher })
  assert.notDeepEqual(readFileSync(journal), before, 'and an apply does change them')
})

test('a live build is not reconciled, and one project can be scoped alone', async t => {
  const h = harness(t, 'tlda-reconcile-scope-', ['paper', 'other'])
  const dispatcher = await h.start()
  await strandOneRevision(dispatcher, h.queueStore, h.worker, { project: 'paper' })
  await strandOneRevision(dispatcher, h.queueStore, h.worker, { project: 'other', revision: 'r9' })

  const scoped = await reconcileStrandedLifecycles({ project: 'other', apply: false, queue: dispatcher })
  assert.deepEqual(scoped.writes.map(write => write.project), ['other'])

  const missing = await reconcileStrandedLifecycles({ project: 'no-such-project', apply: false, queue: dispatcher })
  assert.deepEqual(missing, { ok: false, reason: 'project-not-found', project: 'no-such-project' })

  // A revision with a pending queue row is a live build; its journal `pending`
  // is the truth and must not be overwritten.
  await dispatcher.admitBuild('paper', { revision: 'r2', daemonId: 'd1', branch: 'main' })
  const all = await reconcileStrandedLifecycles({ apply: false, queue: dispatcher })
  assert.equal(all.writes.some(write => write.revision === 'r2'), false)
  assert.ok(all.skips.some(skip => skip.revision === 'r2' && ['queue-row-live', 'worker-running'].includes(skip.skipped)))
})
