import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BuildQueueStore } from './build-queue-store.mjs'
import { closeProjectStore, createProject, initProjectStore } from './project-store.mjs'
import * as dispatch from './build-dispatch.mjs'

// The project record names saves by time for the version wheel and build pill:
// `acceptedAt` for the latest save and `runningBuild` for this project's build
// that is running. Driven through the real dispatcher with one execution slot
// and a transport that holds its workers, as build-status-queued.test.mjs does.
//
// Namespace import so a revision without these readers fails on the assertion.
const settle = () => new Promise(resolve => setTimeout(resolve, 60))
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

async function withQueue(t, projects) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-saves-'))
  await initProjectStore(root)
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  for (const name of projects) createProject({ name, mainFile: 'index.qmd', format: 'qmd' })
  const workers = []
  const dispatcher = dispatch.createDispatcherWithOptions({
    start(job, handlers) { workers.push({ job, handlers }); return { cancel() {} } },
  }, { store: new BuildQueueStore(':memory:'), maxConcurrency: 1 })
  return { dispatcher, workers }
}

test('a second save queued behind this project\'s running build: both saves are named, with their accept times', async t => {
  const { dispatcher, workers } = await withQueue(t, ['paper'])
  await dispatcher.admitBuild('paper', { revision: 'r1212', daemonId: 'd1', branch: 'main' })
  await settle()
  await dispatcher.admitBuild('paper', { revision: 'r1213', daemonId: 'd1', branch: 'main' })
  await settle()
  assert.deepEqual(workers.map(worker => worker.job.sourceRevision), ['r1212'], 'one slot: the first save runs, the second waits')
  assert.equal(dispatch.isRevisionQueued('paper', 'r1213', dispatcher), true, 'the second save is queued')

  const running = dispatch.runningBuildOf?.('paper', dispatcher)
  assert.equal(running?.sourceRevision, 'r1212', 'the running build is the first save')
  assert.equal(typeof running?.acceptSeq, 'number')
  assert.match(String(running?.acceptedAt), ISO)

  const latestAt = dispatch.revisionAcceptedAt?.('paper', 'r1213', dispatcher)
  assert.match(String(latestAt), ISO, 'the latest save carries its accept time')
  assert.ok(Date.parse(latestAt) >= Date.parse(running.acceptedAt), 'the second save was accepted after the first')
})

test('only another project building: this project has no running build, and its queued save still has an accept time', async t => {
  const { dispatcher, workers } = await withQueue(t, ['first', 'second'])
  await dispatcher.admitBuild('first', { revision: 'r1', daemonId: 'd1', branch: 'main' })
  await dispatcher.admitBuild('second', { revision: 'r2', daemonId: 'd1', branch: 'main' })
  await settle()
  assert.deepEqual(workers.map(worker => worker.job.name), ['first'])
  assert.equal(dispatch.isRevisionQueued('second', 'r2', dispatcher), true, 'queued, the case the flag cannot tell apart')

  assert.equal(typeof dispatch.runningBuildOf, 'function')
  assert.equal(dispatch.runningBuildOf('second', dispatcher), null, 'another project holding the slot is not this project\'s build')
  assert.match(String(dispatch.revisionAcceptedAt?.('second', 'r2', dispatcher)), ISO)
  assert.equal(dispatch.revisionAcceptedAt('second', 'not-admitted', dispatcher), null, 'a revision this queue does not hold has no accept time')
})
