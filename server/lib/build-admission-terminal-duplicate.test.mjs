import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import express from 'express'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The status route reads server configuration at import time, and the
// environment a tlda agent session runs in names an environment this config
// does not define. Pinned here so the route half runs the same way everywhere.
const configDir = mkdtempSync(join(tmpdir(), 'tlda-terminal-duplicate-config-'))
const previousConfig = process.env.TLDA_CONFIG_DIR
const previousEnv = process.env.TLDA_ENV
process.env.TLDA_CONFIG_DIR = configDir
delete process.env.TLDA_ENV
writeFileSync(join(configDir, 'server.yaml'), '{}\n')
writeFileSync(join(configDir, 'daemon.yaml'), JSON.stringify({
  environments: { default: 'test', values: { test: {
    database: 'http://127.0.0.1:1', store: 'http://127.0.0.1:1', licenseKey: '',
  } } },
}))
after(() => {
  if (previousConfig === undefined) delete process.env.TLDA_CONFIG_DIR
  else process.env.TLDA_CONFIG_DIR = previousConfig
  if (previousEnv !== undefined) process.env.TLDA_ENV = previousEnv
  rmSync(configDir, { recursive: true, force: true })
})

const { BuildQueueStore } = await import('./build-queue-store.mjs')
const { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } = await import('./project-store.mjs')
const { projectRevisionStatus } = await import('./source-lifecycle.mjs')
const { createDispatcherWithOptions } = await import('./build-dispatch.mjs')
const { default: projectsRouter } = await import('../routes/projects.mjs')

// A duplicate admission is an acknowledgement, not an attempt. The Git HTTP
// receive path and the daemon's explicit admission message can name the same
// proposal, so `admitBuild` sees a row it already holds and returns it. When
// that row is terminal nothing will run for it, and recording the duplicate as
// a new attempt leaves the revision claiming `pending` with no worker to settle
// it: on 31 October 2026, 359 revision lifecycles across 73 projects were reset
// this way, and the eleven that were their project's latest revision then
// reported `building` indefinitely.
const statusOf = async name => projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))
const settle = () => new Promise(resolve => setTimeout(resolve, 60))

function harness(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const queueStore = new BuildQueueStore(':memory:')
  let worker = null
  t.after(async () => {
    await closeProjectStore()
    queueStore.close()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    root,
    queueStore,
    worker: () => worker,
    async start() {
      await initProjectStore(root)
      createProject({ name: 'paper', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
      return createDispatcherWithOptions({
        start(_job, handlers) { worker = handlers; return { cancel() {} } },
      }, { store: queueStore })
    },
  }
}

/**
 * The field state, reached through the real paths that produced it.
 *
 * `retryTerminal` removes the terminal row and admits a new one, so the new
 * submission carries a HIGHER row id — and row id is `acceptSeq`. Before
 * `eb0d59e13` a duplicate admission left an existing journal entry untouched
 * ("first writer wins"), so a revision retried then kept its original, lower
 * `acceptSeq` while its queue row id moved on. Reproduced here by settling an
 * attempt and then performing that retry against the queue store directly,
 * which is exactly the effect the old code had on these two records.
 */
async function retriedBeforeTheResetBranch(dispatcher, queueStore, worker) {
  const first = await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settle()
  await worker().onExit(8, null, 'the first attempt failed')
  queueStore.removeTerminalRevision('paper', 'r1')
  const retried = queueStore.admit({
    project: 'paper',
    revision: 'r1',
    daemonId: 'd1',
    branch: 'main',
    kind: 'build',
    fractionalPriority: 0.5,
    state: 'failed',
    reason: 'the first attempt failed',
  }).row
  assert.ok(retried.id > first.id, 'a retry takes a new, higher submission id')
  return retried
}

test('a duplicate admission of a terminal row keeps the settled lifecycle', async t => {
  const h = harness(t, 'tlda-terminal-duplicate-')
  const dispatcher = await h.start()
  const retried = await retriedBeforeTheResetBranch(dispatcher, h.queueStore, h.worker)

  const before = await statusOf('paper')
  assert.equal(before.status, 'error', 'the settled attempt reads error before the duplicate arrives')
  assert.equal(before.acceptSeq < retried.id, true, 'the journal holds the pre-retry acceptSeq')

  const duplicate = await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settle()

  assert.equal(duplicate.id, retried.id, 'the duplicate returns the row already held')
  const after = await statusOf('paper')
  assert.equal(after.status, 'error', 'a terminal row re-admitted as a duplicate must not read building')
  assert.equal(after.build.state, 'build_failed', 'the recorded disposition survives the duplicate')
  assert.equal(h.queueStore.get('paper', 'r1').state, 'failed', 'and the queue row is still terminal')
})

// The reported symptom, read where it is reported. `buildStatus` on this route
// is overlaid from the source-revision lifecycle, and it is the answer the
// project list, the CLI's `project status` and `errors --wait` all key on, so
// this is the surface on which twelve projects said `building` with no worker.
test('the build status route does not report building after a duplicate admission of a terminal row', async t => {
  const h = harness(t, 'tlda-terminal-duplicate-route-')
  const dispatcher = await h.start()
  await retriedBeforeTheResetBranch(dispatcher, h.queueStore, h.worker)

  const app = express()
  app.use('/api/projects', projectsRouter)
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}`

  const reported = async () => (await (await fetch(`${url}/api/projects/paper/build/status`)).json())
  assert.equal((await reported()).status, 'error', 'the settled failure is what the route reports')

  await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settle()

  const after = await reported()
  assert.equal(after.status, 'error', 'the route still reports the settled attempt, not a build nothing will run')
  assert.notEqual(after.status, 'building')
  assert.equal(after.sourceRevision, 'r1')
})

test('a duplicate admission of a terminal row keeps a completed version record', async t => {
  const h = harness(t, 'tlda-terminal-duplicate-version-')
  const dispatcher = await h.start()
  const retried = await retriedBeforeTheResetBranch(dispatcher, h.queueStore, h.worker)

  // What a successful attempt leaves: a built build phase and a version record.
  // The version record is the half the reset deleted and the queue row cannot
  // reconstruct, which is why losing it matters more than the label.
  const lifecycle = await sourceLifecycleStore('paper')
  lifecycle.recordRevisionPhase('paper', 'r1', 'build', 'built')
  lifecycle.recordRevisionPhase('paper', 'r1', 'version', 'versioned', { ok: true, version: 'v7' })
  h.queueStore.settle(retried.id, 'complete', null)
  assert.equal((await statusOf('paper')).status, 'success')

  await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settle()

  const after = await statusOf('paper')
  assert.equal(after.status, 'success', 'a completed revision stays complete through a duplicate admission')
  assert.deepEqual(after.version?.result, { ok: true, version: 'v7' }, 'the version record is not deleted')
})

test('a genuine retry of a terminal row still resets the lifecycle and runs', async t => {
  const h = harness(t, 'tlda-terminal-retry-')
  const dispatcher = await h.start()
  const first = await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await settle()
  await h.worker().onExit(8, null, 'the first attempt failed')
  assert.equal((await statusOf('paper')).status, 'error')

  const retry = await dispatcher.admitBuild(
    'paper',
    { revision: 'r1', daemonId: 'd1', branch: 'main' },
    { retryTerminal: true },
  )
  await settle()

  assert.ok(retry.id > first.id, 'the retry is a new submission')
  const after = await statusOf('paper')
  assert.equal(after.status, 'building', 'the new attempt is not reported through the old attempt\'s failure')
  assert.equal(after.acceptSeq, retry.id)
  assert.equal(h.queueStore.get('paper', 'r1').state, 'running', 'and the retry actually started')
})

test('a conflicting live-root declaration is still refused on a terminal duplicate', async t => {
  const h = harness(t, 'tlda-terminal-duplicate-roots-')
  const dispatcher = await h.start()
  await retriedBeforeTheResetBranch(dispatcher, h.queueStore, h.worker)
  const lifecycle = await sourceLifecycleStore('paper')
  lifecycle.recordRevisionLiveRoots('paper', 'r1', ['index.qmd'])

  await assert.rejects(
    () => dispatcher.admitBuild(
      'paper',
      { revision: 'r1', daemonId: 'd1', branch: 'main', liveRoots: ['other.qmd'] },
      {},
    ),
    /already record|already recorded/,
    'a duplicate that declares different live roots is the silent-success this must keep surfacing',
  )
  const after = await statusOf('paper')
  assert.equal(after.status, 'error', 'and the refusal does not disturb the settled lifecycle')
})
