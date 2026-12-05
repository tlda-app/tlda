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
  for (const name of projects) createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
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

// The wheel's rows on the sequence the real-browser check ran on testing
// (report#10686192): a save, its build, a second save mid-build, the first build
// done, the second build done -- after two earlier saves, the second of which
// rendered nothing new and so recorded no new version. Each finished save is
// its own row, at its own accept time, opening the version that shows it.
test('every finished save is a wheel row at its accept time: none renamed by its build time, none lost to an unchanged render', async t => {
  const { sourceLifecycleStore } = await import('./project-store.mjs')
  const { wheelBuiltRows } = await import('../../src/pills/build-currency.mjs').then(m => ({ wheelBuiltRows: m.wheelBuiltRows }))
  const store = new BuildQueueStore(':memory:')
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-saves-'))
  await initProjectStore(root)
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'paper', documentRoots: [{ path: 'main.tex', format: 'svg' }] })
  const workers = []
  const dispatcher = dispatch.createDispatcherWithOptions({
    start(job, handlers) { workers.push({ job, handlers }); return { cancel() {} } },
  }, { store, maxConcurrency: 1 })
  const lifecycle = await sourceLifecycleStore('paper')
  const acceptedAt = (revision, iso) => store.db.prepare('UPDATE build_submissions SET created_at = ? WHERE revision = ?').run(iso, revision)
  // What the build records when it finishes: its version (a new recorded
  // version, or the standing one when the render did not change), then exit.
  const finish = async (revision, shadowVersion) => {
    lifecycle.recordRevisionPhase('paper', revision, 'version', 'versioned', { shadowVersion, disposition: 'committed' })
    lifecycle.recordRevisionPhase('paper', revision, 'build', 'built', { ok: true })
    await workers.find(worker => worker.job.sourceRevision === revision).handlers.onExit(0, null, '')
    await settle()
  }
  const rows = () => {
    const saves = dispatch.builtSavesOf?.('paper', lifecycle.listRevisionLifecycles('paper'), { queue: dispatcher }) ?? null
    return (wheelBuiltRows?.(saves) ?? null)?.map(row => ({ save: row.key, at: new Date(row.timestamp).toISOString(), opens: row.hash }))
  }

  // Two Go saves, 8:10 and 8:13. The 8:13 save's render is the 8:10 one.
  await dispatcher.admitBuild('paper', { revision: 'r0810', daemonId: 'd1', branch: 'main' })
  acceptedAt('r0810', '2026-11-23T13:10:45.000Z')
  await settle()
  await finish('r0810', 'shadow-a')
  await dispatcher.admitBuild('paper', { revision: 'r0813', daemonId: 'd1', branch: 'main' })
  acceptedAt('r0813', '2026-11-23T13:13:22.000Z')
  await settle()
  await finish('r0813', 'shadow-a')

  // The 8:15 save builds; the 8:16 save arrives mid-build.
  await dispatcher.admitBuild('paper', { revision: 'r0815', daemonId: 'd1', branch: 'main' })
  acceptedAt('r0815', '2026-11-23T13:15:53.000Z')
  await settle()
  await dispatcher.admitBuild('paper', { revision: 'r0816', daemonId: 'd1', branch: 'main' })
  acceptedAt('r0816', '2026-11-23T13:16:05.000Z')
  await settle()
  assert.equal(dispatch.runningBuildOf('paper', dispatcher)?.sourceRevision, 'r0815')
  assert.equal(dispatch.isRevisionQueued('paper', 'r0816', dispatcher), true)

  // First build done at 8:16:35: the 8:15 save keeps its 8:15 time.
  await finish('r0815', 'shadow-b')
  assert.deepEqual(rows(), [
    { save: 'r0815', at: '2026-11-23T13:15:53.000Z', opens: 'shadow-b' },
    { save: 'r0813', at: '2026-11-23T13:13:22.000Z', opens: 'shadow-a' },
    { save: 'r0810', at: '2026-11-23T13:10:45.000Z', opens: 'shadow-a' },
  ])

  // Second build done at 8:16:55: a new row for the 8:16 save, nothing renamed.
  await finish('r0816', 'shadow-c')
  assert.deepEqual(rows(), [
    { save: 'r0816', at: '2026-11-23T13:16:05.000Z', opens: 'shadow-c' },
    { save: 'r0815', at: '2026-11-23T13:15:53.000Z', opens: 'shadow-b' },
    { save: 'r0813', at: '2026-11-23T13:13:22.000Z', opens: 'shadow-a' },
    { save: 'r0810', at: '2026-11-23T13:10:45.000Z', opens: 'shadow-a' },
  ])
})

async function concurrentHarness(t) {
  const { sourceLifecycleStore } = await import('./project-store.mjs')
  const { projectRevisionStatus } = await import('./project-revision-status.mjs')
  const currency = await import('../../src/pills/build-currency.mjs')
  const progress = await import('../../src/pills/build-progress-label.mjs')
  const store = new BuildQueueStore(':memory:')
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-saves-'))
  await initProjectStore(root)
  t.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'paper', documentRoots: [{ path: 'main.tex', format: 'svg' }] })
  const workers = []
  const dispatcher = dispatch.createDispatcherWithOptions({
    start(job, handlers) { workers.push({ job, handlers }); return { cancel() {} } },
  }, { store, maxConcurrency: 2 })
  const lifecycle = await sourceLifecycleStore('paper')
  const acceptedAt = (revision, iso) => store.db.prepare('UPDATE build_submissions SET created_at = ? WHERE revision = ?').run(iso, revision)
  const finish = async (revision, shadowVersion) => {
    lifecycle.recordRevisionPhase('paper', revision, 'version', 'versioned', { shadowVersion, disposition: 'committed' })
    lifecycle.recordRevisionPhase('paper', revision, 'build', 'built', { ok: true })
    rendered = revision
    await workers.find(worker => worker.job.sourceRevision === revision).handlers.onExit(0, null, '')
    await settle()
  }
  const formatTime = (ts, { seconds = false } = {}) => new Date(ts).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), timeZone: 'UTC' }).replace(/ /g, ' ')
  let rendered = null
  // The wheel and pill, read through the functions the two components call,
  // from the fields the project record sends.
  const view = () => {
    const rows = lifecycle.listRevisionLifecycles('paper')
    const status = projectRevisionStatus(rows, { submission: id => store.submission(id) })
    const runningBuilds = dispatch.runningBuildsOf?.('paper', dispatcher) ?? []
    const record = {
      sourceRevision: status.sourceRevision,
      acceptSeq: status.acceptSeq,
      buildStatus: status.status,
      buildQueued: status.status === 'building' && dispatch.isRevisionQueued('paper', status.sourceRevision, dispatcher),
      acceptedAt: dispatch.revisionAcceptedAt('paper', status.sourceRevision, dispatcher),
      runningBuild: dispatch.runningBuildOf('paper', dispatcher),
      runningBuilds,
      builtSaves: dispatch.builtSavesOf('paper', rows, { queue: dispatcher }),
    }
    const renderedSeq = rows.find(row => row.sourceRevision === rendered)?.acceptSeq ?? null
    const verdict = currency.describeBuildCurrency({
      renderedRevision: rendered, renderedSeq, savedRevision: record.sourceRevision, savedSeq: record.acceptSeq,
      status: record.buildStatus, queued: record.buildQueued,
    })
    const top = verdict.loud || verdict.state === 'stale-building' || verdict.state === 'stale-queued'
    const builtTimes = (currency.wheelBuiltRows(record.builtSaves) || []).map(row => row.timestamp)
    const listed = top ? [Date.parse(record.acceptedAt), ...builtTimes] : builtTimes
    const times = currency.wheelRowTimes(listed, formatTime)
    const wheel = top
      ? [currency.wheelSaveEntryText({ state: verdict.state, savedHash: record.sourceRevision.slice(0, 7), savedTime: times[0] }), ...times.slice(1)]
      : times
    const building = progress.buildingSaveLabel({
      running: record.runningBuild, runningBuilds: record.runningBuilds,
      savedRevision: record.sourceRevision, savedAt: record.acceptedAt, queued: record.buildQueued, formatTime,
    })
    const pill = progress.buildProgressLabel({ visible: false, phase: null, detail: null, activityLabel: '', building })
    return { wheel, pill }
  }
  const admit = async (revision, iso) => {
    await dispatcher.admitBuild('paper', { revision, daemonId: 'd1', branch: 'main' })
    acceptedAt(revision, iso)
    await settle()
  }
  return { workers, finish, view, admit }
}

// Two saves of one project building at once, one per execution slot (the
// default two slots; chief's choice for (a), chat#10686757): the wheel's top row
// is the newest save building, the pill names both saves, and as each build
// finishes its save becomes a row at its accept time and leaves the pill.
test('two concurrent builds of one project: the wheel and the pill as both start, the older finishes, then the newer', async t => {
  const { workers, finish, view, admit } = await concurrentHarness(t)
  // An earlier save, built: 2:07.
  await admit('r0207', '2026-11-23T02:07:10.000Z')
  await finish('r0207', 'shadow-a')
  assert.deepEqual(view(), { wheel: ['2:07 AM'], pill: '' })

  // 2:12 and 2:13: the second save starts its own build beside the first.
  await admit('r0212', '2026-11-23T02:12:20.000Z')
  await admit('r0213', '2026-11-23T02:13:05.000Z')
  assert.deepEqual(workers.map(worker => worker.job.sourceRevision), ['r0207', 'r0212', 'r0213'], 'two slots: both saves build at once')
  assert.deepEqual(view(), { wheel: ['2:13 AM · building', '2:07 AM'], pill: 'building the 2:12 and 2:13 AM saves' })

  // The 2:12 build finishes: its row at 2:12, the 2:13 save still building.
  await finish('r0212', 'shadow-b')
  assert.deepEqual(view(), { wheel: ['2:13 AM · building', '2:12 AM', '2:07 AM'], pill: 'building the 2:13 AM save' })

  // The 2:13 build finishes: idle, every save its own row at its own time.
  await finish('r0213', 'shadow-c')
  assert.deepEqual(view(), { wheel: ['2:13 AM', '2:12 AM', '2:07 AM'], pill: '' })
})

// Two listed saves in one minute are told apart by their seconds; a save alone
// in its minute keeps the minute format.
test('two saves in one minute: the wheel rows and the pill name them with seconds', async t => {
  const { finish, view, admit } = await concurrentHarness(t)
  await admit('r0937', '2026-11-23T09:37:40.000Z')
  await finish('r0937', 'shadow-a')
  await admit('r093812', '2026-11-23T09:38:12.000Z')
  await admit('r093824', '2026-11-23T09:38:24.000Z')
  assert.deepEqual(view(), { wheel: ['9:38 AM · building', '9:37 AM'], pill: 'building the 9:38:12 and 9:38:24 AM saves' })

  await finish('r093812', 'shadow-b')
  assert.deepEqual(view(), { wheel: ['9:38:24 AM · building', '9:38:12 AM', '9:37 AM'], pill: 'building the 9:38 AM save' })

  await finish('r093824', 'shadow-c')
  assert.deepEqual(view(), { wheel: ['9:38:24 AM', '9:38:12 AM', '9:37 AM'], pill: '' })
})

test('two saves in different minutes keep the minute format', async t => {
  const { finish, view, admit } = await concurrentHarness(t)
  await admit('r0937', '2026-11-23T09:37:50.000Z')
  await admit('r0938', '2026-11-23T09:38:05.000Z')
  assert.equal(view().pill, 'building the 9:37 and 9:38 AM saves')

  await finish('r0937', 'shadow-a')
  await finish('r0938', 'shadow-b')
  assert.deepEqual(view(), { wheel: ['9:38 AM', '9:37 AM'], pill: '' })
})
