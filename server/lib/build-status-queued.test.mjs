import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BuildQueueStore } from './build-queue-store.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { createDispatcherWithOptions, isRevisionQueued as queued } from './build-dispatch.mjs'

// A build waiting behind another has always read `building`, and every waiter and
// older client keys on that word, so it stays. What is added is a separate answer
// to "has anything started", taken from the queue's own rows, which a restart
// resets by itself and which no write has to succeed to keep true. This drives
// the real dispatcher and lifecycle store with one execution slot and a transport
// that holds its workers.
const statusOf = async name => projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))
const settle = () => new Promise(resolve => setTimeout(resolve, 60))

test('a build behind another is queued, still reads building, and stops being queued once it starts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-queued-status-'))
  await initProjectStore(root)
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'first', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  createProject({ name: 'second', documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
  const workers = {}
  const dispatcher = createDispatcherWithOptions({
    start(job, handlers) { workers[job.name] = handlers; return { cancel() {} } },
  }, { store: new BuildQueueStore(':memory:'), maxConcurrency: 1 })
  const isRevisionQueued = (project, revision) => queued(project, revision, dispatcher)

  assert.equal(isRevisionQueued('first', 'r1'), false, 'nothing is queued before anything is admitted')
  await dispatcher.admitBuild('first', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await dispatcher.admitBuild('second', { revision: 'r2', daemonId: 'd1', branch: 'main' })
  await settle()

  assert.ok(workers.first && !workers.second, 'one slot: the first runs, the second waits')
  assert.equal(isRevisionQueued('first', 'r1'), false, 'the running build is not queued')
  assert.equal(isRevisionQueued('second', 'r2'), true, 'the waiting build is queued')
  assert.equal(isRevisionQueued('second', 'other-revision'), false, 'only the revision that is waiting')
  // Old clients and every waiter see exactly what they always saw.
  assert.equal((await statusOf('first')).status, 'building')
  assert.equal((await statusOf('second')).status, 'building', 'the wire status does not change')

  await workers.first.onExit(0)
  await settle()
  assert.ok(workers.second, 'the slot freed and the second started')
  assert.equal(isRevisionQueued('second', 'r2'), false, 'once started it is no longer queued')
  assert.equal((await statusOf('second')).status, 'building')
})

test('retrying a failed revision reports building while waiting for an executor slot', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-retry-queued-'))
  await initProjectStore(root)
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'paper', documentRoots: ['main.tex'] })
  createProject({ name: 'occupant', documentRoots: ['main.tex'] })
  const workers = {}
  const store = new BuildQueueStore(':memory:')
  t.after(() => store.close())
  const dispatcher = createDispatcherWithOptions({
    start(job, handlers) { workers[job.name] = handlers; return { cancel() {} } },
  }, { store, maxConcurrency: 1 })
  const first = await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1' })
  await workers.paper.onExit(1)
  assert.equal((await statusOf('paper')).status, 'error')
  await dispatcher.admitBuild('occupant', { revision: 'r2', daemonId: 'd1' })
  const retry = await dispatcher.admitBuild('paper', { revision: 'r1', daemonId: 'd1' }, { retryTerminal: true })
  assert.ok(retry.id > first.id)
  assert.equal(queued('paper', 'r1', dispatcher), true)
  const status = await statusOf('paper')
  assert.equal(status.status, 'building')
  assert.equal(status.acceptSeq, retry.id)
  await workers.occupant.onExit(0)
  assert.equal(queued('paper', 'r1', dispatcher), false)
  assert.equal((await statusOf('paper')).status, 'building')
  await workers.paper.onExit(1)
  assert.equal((await statusOf('paper')).status, 'error')
})
