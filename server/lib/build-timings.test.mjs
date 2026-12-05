import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import express from 'express'

import { convertChatEvent } from '../../src/fleet/convert-chat-event.mjs'
import {
  assembleBuildTimings,
  buildCardMetadata,
  normalizeBuildTimings,
} from './build-timings.mjs'

const configDir = mkdtempSync(join(tmpdir(), 'tlda-build-timings-config-'))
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
const { initSyncRooms, closeAllRooms, onGlobalEvent } = await import('./sync-rooms.mjs')
const { buildDocument } = await import('./build-document.mjs')
const { createForkTransport, createRemoteTransport } = await import('./build-transport.mjs')
const { createDispatcherWithOptions, isRevisionQueued } = await import('./build-dispatch.mjs')
const { finalizeBuildVersion, setBuildReporter } = await import('./build-runner.mjs')
const { materializeBuildInstance } = await import('./build-instance.mjs')
const { commitSnapshot } = await import('./shadow-repo.mjs')
const { default: projectsRouter } = await import('../routes/projects.mjs')

test('assembleBuildTimings and normalizeBuildTimings preserve exact fields, normalize timestamps, and never fabricate 0 for unmeasured phases', () => {
  assert.equal(normalizeBuildTimings(null), null)
  assert.equal(normalizeBuildTimings(undefined), null)

  const quartoTimings = assembleBuildTimings({
    job: {
      sourceSubmittedAt: '2026-11-15T03:05:10-05:00',
      queuedAt: '2026-11-15T08:05:11.000Z',
      startedAt: '2026-11-15T08:05:12.250Z',
      knitrCacheKept: ['decks/nsw-precision-nov05_cache'],
    },
    instanceTimings: {
      seedOutputMs: 12,
      seedCachesMs: 8,
      sourceMs: 45,
      companionMs: 5,
      totalMs: 70,
      sourceFiles: 19,
      sourceBytes: 49152,
      knitrCacheKept: ['chapters/chapter-sampling_cache', 'decks/nsw-precision-nov05'],
    },
    adapterTimings: {
      renderMs: 3840,
      stageRetainMs: 27,
      linkMs: 11,
    },
    completedAt: '2026-11-15T08:05:16.500Z',
  })

  assert.deepEqual(quartoTimings, {
    sourceSubmittedAt: '2026-11-15T08:05:10.000Z',
    queuedAt: '2026-11-15T08:05:11.000Z',
    startedAt: '2026-11-15T08:05:12.250Z',
    instanceReadyMs: 70,
    instance: {
      seedOutputMs: 12,
      seedCachesMs: 8,
      sourceMs: 45,
      companionMs: 5,
      sourceFiles: 19,
      sourceBytes: 49152,
    },
    renderMs: 3840,
    stageRetainMs: 27,
    linkMs: 11,
    knitrCacheKept: ['chapters/chapter-sampling', 'decks/nsw-precision-nov05'],
    completedAt: '2026-11-15T08:05:16.500Z',
  })

  // Counterfactual / negative control: non-Quarto or pre-materialization records
  // leave unmeasured metrics as `null` (never fake `0`) and invalid values as `null`.
  const partial = normalizeBuildTimings({
    sourceSubmittedAt: 'not-a-timestamp',
    queuedAt: '2026-11-15T08:05:11.000Z',
    startedAt: null,
    instanceReadyMs: undefined,
    instance: null,
    renderMs: undefined,
    stageRetainMs: -5,
    linkMs: Number.NaN,
    knitrCacheKept: null,
    completedAt: null,
  })
  assert.deepEqual(partial, {
    sourceSubmittedAt: null,
    queuedAt: '2026-11-15T08:05:11.000Z',
    startedAt: null,
    instanceReadyMs: null,
    instance: null,
    renderMs: null,
    stageRetainMs: null,
    linkMs: null,
    knitrCacheKept: [],
    completedAt: null,
  })
})

test('both local ForkTransport and remote RemoteTransport allowlists forward timing fields and tolerate absence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-transport-timings-'))
  try {
    const workerScript = join(root, 'capture-worker.mjs')
    writeFileSync(
      workerScript,
      `process.on('message', msg => { process.send({ t: 'captured', msg }); process.exit(0) })\n`,
    )

    const captureFork = async job => {
      const captured = []
      let resolveExit
      const exited = new Promise(resolve => { resolveExit = resolve })
      await createForkTransport(workerScript).start(
        { name: 'course', kind: 'build', sourceRevision: 'rev-1', acceptSeq: 1, osPriority: 0, ...job },
        {
          onMessage: message => { if (message?.t === 'captured') captured.push(message.msg) },
          onError: () => {},
          onExit: () => resolveExit(),
        },
      )
      await exited
      return captured[0]
    }

    const withTimings = await captureFork({
      branch: 'main',
      sourceSubmittedAt: '2026-11-15T08:00:00.000Z',
      queuedAt: '2026-11-15T08:00:01.000Z',
      startedAt: '2026-11-15T08:00:02.000Z',
      knitrCacheKept: ['decks/nsw-precision-nov05'],
    })
    assert.equal(withTimings.sourceSubmittedAt, '2026-11-15T08:00:00.000Z')
    assert.equal(withTimings.queuedAt, '2026-11-15T08:00:01.000Z')
    assert.equal(withTimings.startedAt, '2026-11-15T08:00:02.000Z')
    assert.deepEqual(withTimings.knitrCacheKept, ['decks/nsw-precision-nov05'])

    const omittedFork = await captureFork({ branch: 'main' })
    assert.equal('sourceSubmittedAt' in omittedFork, false)
    assert.equal('queuedAt' in omittedFork, false)
    assert.equal('startedAt' in omittedFork, false)
    assert.equal('knitrCacheKept' in omittedFork, false)

    class FakeSocket extends EventEmitter {
      constructor() {
        super()
        this.readyState = 1
        this.sent = []
      }
      send(payload) { this.sent.push(JSON.parse(payload)) }
      close() {}
    }

    const captureRemote = async job => {
      const sockets = []
      const stagingRoot = join(root, `stage-${Math.random().toString(16).slice(2)}`)
      const remote = createRemoteTransport({
        executorUrl: 'ws://127.0.0.1:7711',
        token: 'secret',
        stagingRoot,
        colocated: true,
        expectedRevision: 'abc1234',
        healthRetryBudgetMs: 0,
        readProject: async () => ({ name: 'course', format: 'qmd' }),
        publishedHead: async () => 'head-rev',
        fetchImpl: async () => new Response(JSON.stringify({ ok: true, protocol: 3, revision: 'abc1234' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
        connect: () => {
          const socket = new FakeSocket()
          sockets.push(socket)
          setImmediate(() => socket.emit('open'))
          return socket
        },
      })
      remote.start(
        { name: 'course', kind: 'build', sourceRevision: 'rev-1', acceptSeq: 1, branch: 'main', ...job },
        { onMessage: () => {}, onError: () => {}, onExit: () => {} },
      )
      for (let i = 0; i < 100 && (!sockets[0] || sockets[0].sent.length === 0); i++) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      return sockets[0].sent[0]
    }

    const remoteFrame = await captureRemote({
      sourceSubmittedAt: '2026-11-15T08:00:00.000Z',
      queuedAt: '2026-11-15T08:00:01.000Z',
      startedAt: '2026-11-15T08:00:02.000Z',
    })
    assert.equal(remoteFrame.t, 'job')
    assert.equal(remoteFrame.job.sourceSubmittedAt, '2026-11-15T08:00:00.000Z')
    assert.equal(remoteFrame.job.queuedAt, '2026-11-15T08:00:01.000Z')
    assert.equal(remoteFrame.job.startedAt, '2026-11-15T08:00:02.000Z')

    const remoteOmitted = await captureRemote({})
    assert.equal('sourceSubmittedAt' in remoteOmitted.job, false)
    assert.equal('queuedAt' in remoteOmitted.job, false)
    assert.equal('startedAt' in remoteOmitted.job, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('buildDocument merges Quarto render/stageRetain/link timings and keeps them null for non-Quarto adapters', async () => {
  const baseTimings = assembleBuildTimings({
    job: {
      sourceSubmittedAt: '2026-11-15T08:01:00.000Z',
      queuedAt: '2026-11-15T08:01:01.000Z',
      startedAt: '2026-11-15T08:01:02.000Z',
    },
    instanceTimings: {
      seedOutputMs: 4,
      seedCachesMs: 6,
      sourceMs: 20,
      companionMs: 2,
      totalMs: 32,
      sourceFiles: 5,
      sourceBytes: 2048,
      knitrCacheKept: ['decks/nsw-precision-nov05_cache'],
    },
  })

  const versionedQuarto = []
  const quartoOut = await buildDocument(
    { name: 'deck', format: 'qmd' },
    { name: 'deck', sourceRevision: 'rev-q', acceptSeq: 3, timings: baseTimings, log: () => {} },
    {
      adapter: {
        id: 'quarto',
        ownsCompletion: false,
        view: { kind: 'slides' },
        build: async () => ({
          manifest: { pages: [{ file: 'deck.html' }] },
          ok: true,
          timings: { renderMs: 2150, stageRetainMs: 19, linkMs: 7 },
        }),
      },
      versioner: async details => { versionedQuarto.push(details) },
      finalizer: async () => {},
      completer: () => {},
      rootWriter: () => {},
    },
  )
  assert.equal(quartoOut.timings.renderMs, 2150)
  assert.equal(quartoOut.timings.stageRetainMs, 19)
  assert.equal(quartoOut.timings.linkMs, 7)
  assert.deepEqual(quartoOut.timings.knitrCacheKept, ['decks/nsw-precision-nov05'])
  assert.deepEqual(versionedQuarto[0].timings, quartoOut.timings)

  const versionedNonQuarto = []
  const nonQuartoOut = await buildDocument(
    { name: 'notes', format: 'markdown' },
    { name: 'notes', sourceRevision: 'rev-m', acceptSeq: 4, timings: baseTimings, log: () => {} },
    {
      adapter: {
        id: 'markdown',
        ownsCompletion: false,
        view: { kind: 'markdown' },
        build: async () => ({
          manifest: { pages: [{ file: 'notes.html' }] },
          ok: true,
        }),
      },
      versioner: async details => { versionedNonQuarto.push(details) },
      finalizer: async () => {},
      completer: () => {},
      rootWriter: () => {},
    },
  )
  assert.equal(nonQuartoOut.timings.renderMs, null)
  assert.equal(nonQuartoOut.timings.stageRetainMs, null)
  assert.equal(nonQuartoOut.timings.linkMs, null)
  assert.equal(nonQuartoOut.timings.instanceReadyMs, 32)
  assert.deepEqual(versionedNonQuarto[0].timings, nonQuartoOut.timings)
})

test('finalizeBuildVersion, buildCardMetadata, and convertChatEvent carry metadata.timings and default omitted timings to null', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-card-timings-'))
  const name = 'card-course'
  let first = null
  let second = null
  let third = null
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const base = await git.acceptRevision({
      project: name,
      files: [{ path: 'index.qmd', content: '# Base\n' }],
      message: 'base',
    })
    const revWithTimings = await git.acceptRevision({
      project: name,
      parent: base,
      files: [{ path: 'index.qmd', content: '# Updated with timings\n' }],
      message: 'with timings',
    })
    const revLegacy = await git.acceptRevision({
      project: name,
      parent: revWithTimings,
      files: [{ path: 'index.qmd', content: '# Legacy worker omit\n' }],
      message: 'legacy worker',
    })

    first = await materializeBuildInstance({ name, sourceRevision: base, buildTree: base, lifecycle, temporaryRoot: root })
    assert.equal((await commitSnapshot(name, base, { snapshotSourceDir: first.source })).status, 'committed')

    second = await materializeBuildInstance({ name, sourceRevision: revWithTimings, buildTree: revWithTimings, lifecycle, temporaryRoot: root })
    const emitted = []
    setBuildReporter({
      broadcastSignal: () => {},
      writeSentinel: () => ({}),
      emitGlobalEvent: (type, payload) => { emitted.push({ type, payload }) },
      updateProject: async () => {},
      recordRevisionPhase: () => null,
    })

    const inputTimings = assembleBuildTimings({
      job: {
        sourceSubmittedAt: '2026-11-15T08:10:00.000Z',
        queuedAt: '2026-11-15T08:10:01.000Z',
        startedAt: '2026-11-15T08:10:02.000Z',
      },
      instanceTimings: second.timings,
      adapterTimings: { renderMs: 1520, stageRetainMs: 14, linkMs: 6 },
    })

    const recorded = await finalizeBuildVersion({
      name,
      projDir: second.project,
      snapshotSourceDir: second.source,
      expectedPages: 1,
      buildErrSnapshot: [],
      buildWarnSnapshot: [],
      sourceRevision: revWithTimings,
      acceptSeq: 2,
      lastBuildSuccess: null,
      timings: inputTimings,
    })
    assert.equal(recorded.committed, true)
    assert.ok(recorded.timings?.completedAt, 'finalizeBuildVersion stamps completedAt')
    const emittedCards = emitted.filter(e => e.type === 'build-card')
    assert.equal(emittedCards.length, 1)
    assert.deepEqual(emittedCards[0].payload.timings, recorded.timings)

    const cardMeta = buildCardMetadata(emittedCards[0].payload)
    const renderedMsg = convertChatEvent({
      id: 99,
      type: 'chat',
      from_id: 'fleet:tlda',
      recipients: ['fleet:agent'],
      text: `Build ${emittedCards[0].payload.hash} — ${name}`,
      timestamp: recorded.timings.completedAt,
      metadata: JSON.stringify(cardMeta),
    })
    assert.equal(renderedMsg.metadata.type, 'build_result')
    assert.deepEqual(renderedMsg.metadata.timings, recorded.timings)

    // Pre-change worker omitting `timings`: card metadata carries `timings: null`.
    emitted.length = 0
    third = await materializeBuildInstance({ name, sourceRevision: revLegacy, buildTree: revLegacy, lifecycle, temporaryRoot: root })
    const legacyRecorded = await finalizeBuildVersion({
      name,
      projDir: third.project,
      snapshotSourceDir: third.source,
      expectedPages: 1,
      buildErrSnapshot: [],
      buildWarnSnapshot: [],
      sourceRevision: revLegacy,
      acceptSeq: 3,
      lastBuildSuccess: null,
    })
    assert.equal(legacyRecorded.committed, true)
    const legacyCards = emitted.filter(e => e.type === 'build-card')
    assert.equal(legacyCards.length, 1)
    assert.equal(legacyCards[0].payload.timings, null)
    const legacyMeta = buildCardMetadata(legacyCards[0].payload)
    assert.equal(legacyMeta.timings, null)
  } finally {
    setBuildReporter(null)
    await closeProjectStore()
    if (first) rmSync(first.root, { recursive: true, force: true })
    if (second) rmSync(second.root, { recursive: true, force: true })
    if (third) rmSync(third.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test('end-to-end dispatcher + forked worker + GET /api/projects/:name/build/status reports null while building, full timings on completion, and null for pre-change workers', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-e2e-build-timings-'))
  const store = new BuildQueueStore(':memory:')
  await initProjectStore(root)
  initSyncRooms(root)
  createProject({ name: 'paper', documentRoots: [{ path: 'main.md', format: 'markdown' }] })

  const cards = []
  let releaseGate = null
  const gateOpen = new Promise(resolve => { releaseGate = resolve })
  let gateActive = true

  const gatedTransport = {
    start: (job, handlers) => {
      let realHandle = null
      let cancelledReason = null
      const launch = async () => {
        if (gateActive) await gateOpen
        if (cancelledReason !== null) return
        realHandle = await createForkTransport().start(job, handlers)
        if (cancelledReason !== null) realHandle.cancel(cancelledReason)
      }
      launch().catch(err => handlers.onError?.(err))
      return {
        cancel(reason = 'cancelled') {
          cancelledReason = reason
          realHandle?.cancel(reason)
        },
        setPriority(priority) {
          realHandle?.setPriority?.(priority)
        },
      }
    },
  }

  const offGlobalEvent = onGlobalEvent(event => {
    if (event?.type === 'build-card' && event.name === 'paper') cards.push(event)
  })
  const dispatcher = createDispatcherWithOptions(gatedTransport, { store })

  const app = express()
  app.use('/api/projects', projectsRouter)
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  t.after(async () => {
    offGlobalEvent()
    releaseGate?.()
    await dispatcher.killAllDispatchedBuilds()
    await new Promise(resolve => server.close(resolve))
    store.close()
    closeAllRooms()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })

  const url = `http://127.0.0.1:${server.address().port}`
  const getStatus = async () => (await (await fetch(`${url}/api/projects/paper/build/status`)).json())

  const lifecycle = await sourceLifecycleStore('paper')
  const git = await lifecycle.gitRepository()
  const buildTree1 = await git.acceptRevision({
    project: 'paper',
    files: [{ path: 'main.md', content: '# Paper\n\nEnd-to-end timing verification.\n' }],
    message: 'build tree 1',
  })
  const rev1 = await git.acceptRevision({
    project: 'paper',
    files: [{ path: 'main.md', content: '# Paper\n\nEnd-to-end timing verification.\n' }],
    message: `initial markdown commit\n\nTlda-Build-Tree: ${buildTree1}`,
    author: { date: '2026-11-15T08:00:00.000Z' },
  })

  await dispatcher.admitBuild('paper', { revision: rev1, daemonId: 'd1', branch: 'main' })

  // While running (held before worker spawn), `/build/status` must expose `timings: null`.
  const whileRunning = await getStatus()
  assert.equal(whileRunning.status, 'building')
  assert.equal(whileRunning.timings, null)

  gateActive = false
  releaseGate()

  let completed = null
  let lastStatus = null
  const completionDeadline = Date.now() + 30_000
  while (Date.now() < completionDeadline) {
    const candidate = await getStatus()
    lastStatus = candidate
    if (candidate.status === 'success' && dispatcher.inspect().running.length === 0) {
      completed = candidate
      break
    }
    if (candidate.status === 'error') {
      assert.fail(`unexpected build error: ${JSON.stringify(candidate)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.ok(completed, `expected forked worker build to complete within 30 seconds; status=${JSON.stringify(lastStatus)}; queue=${JSON.stringify(dispatcher.inspect())}`)
  assert.equal(completed.sourceRevision, rev1)
  assert.ok(completed.timings, 'completed build exposes timings object')
  assert.equal(completed.timings.sourceSubmittedAt, '2026-11-15T08:00:00.000Z')
  assert.match(completed.timings.queuedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.match(completed.timings.startedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.match(completed.timings.completedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.ok(Date.parse(completed.timings.startedAt) >= Date.parse(completed.timings.queuedAt))
  assert.ok(Date.parse(completed.timings.completedAt) >= Date.parse(completed.timings.startedAt))
  assert.equal(typeof completed.timings.instanceReadyMs, 'number')
  assert.equal(typeof completed.timings.instance.seedOutputMs, 'number')
  assert.equal(typeof completed.timings.instance.seedCachesMs, 'number')
  assert.equal(typeof completed.timings.instance.sourceMs, 'number')
  assert.equal(typeof completed.timings.instance.companionMs, 'number')
  assert.equal(completed.timings.instance.sourceFiles, 1)
  assert.ok(completed.timings.instance.sourceBytes > 0)
  // Markdown adapter does not measure Quarto phases — must be null, never 0.
  assert.equal(completed.timings.renderMs, null)
  assert.equal(completed.timings.stageRetainMs, null)
  assert.equal(completed.timings.linkMs, null)
  assert.deepEqual(completed.timings.knitrCacheKept, [])

  assert.equal(cards.length, 1, 'committed build emits one build-card')
  assert.deepEqual(cards[0].timings, completed.timings)
  assert.deepEqual(buildCardMetadata(cards[0]).timings, completed.timings)

  // Backward compatibility: a pre-change worker recording `{ ok: true }` with no
  // `timings` exposes `timings: null` on `/build/status`.
  const revLegacy = await git.acceptRevision({
    project: 'paper',
    parent: rev1,
    files: [{ path: 'main.md', content: '# Paper\n\nPre-rollout worker result.\n' }],
    message: 'legacy result',
  })
  const legacyRow = store.admit({
    project: 'paper',
    revision: revLegacy,
    daemonId: 'd1',
    branch: 'main',
    fractionalPriority: 0.5,
  }).row
  store.settle(legacyRow.id, 'complete', null)
  lifecycle.recordRevisionAdmission('paper', revLegacy, legacyRow.id)
  lifecycle.recordRevisionPhase('paper', revLegacy, 'build', 'built', { ok: true })
  assert.equal(isRevisionQueued('paper', revLegacy, dispatcher), false)

  const legacyStatus = await getStatus()
  assert.equal(legacyStatus.status, 'success')
  assert.equal(legacyStatus.sourceRevision, revLegacy)
  assert.equal(legacyStatus.timings, null)
})
