import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { publishBuildInstance } from './build-dispatch.mjs'
import { finalizeBuildVersion, getBuildReporter, setBuildReporter } from './build-runner.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { commitSnapshot, currentVersion, ensureShadowRepo } from './shadow-repo.mjs'

function git(repo, ...args) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function scenario(run) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-history-publication-'))
  const name = 'history-paper'
  const direct = getBuildReporter()
  const notices = []
  try {
    await initProjectStore(join(root, 'projects'))
    createProject({ name, documentRoots: [{ path: 'main.qmd', format: 'qmd' }] })
    const lifecycle = await sourceLifecycleStore(name, { context: { referencedRoots: ['main.qmd'] } })
    const source = await lifecycle.gitRepository()
    const base = await source.acceptRevision({ project: name, files: [{ path: 'main.qmd', content: 'retained text' }], message: 'base' })
    await source.advanceHead(name, base, null)
    const older = await source.acceptRevision({ project: name, parent: base, files: [{ path: 'main.qmd', content: 'older accepted text' }], message: 'older edit' })
    const newer = await source.acceptRevision({ project: name, parent: older, files: [{ path: 'main.qmd', content: 'newer accepted text' }], message: 'newer edit' })
    const durable = await ensureShadowRepo(name)
    writeFileSync(join(durable, 'main.qmd'), 'retained text')
    git(durable, 'add', 'main.qmd')
    git(durable, 'commit', '-m', 'Build at retained base')
    const baseHash = git(durable, 'rev-parse', 'HEAD')
    setBuildReporter({
      ...direct,
      writeSentinel: async (doc, patch) => { notices.push({ type: 'sentinel', doc, patch }); return { skipped: false } },
      emitGlobalEvent: (type, payload) => { notices.push({ type, payload }) },
    })
    function instance(label, text) {
      const path = join(root, label)
      mkdirSync(join(path, 'source'), { recursive: true })
      writeFileSync(join(path, 'source', 'main.qmd'), text)
      return path
    }
    function reports(revision, acceptSeq, svgsReadyAt, forceEmpty = false) {
      return [{ method: 'finalizeBuildVersion', args: [name, {
        sourceRevision: revision, acceptSeq, svgsReadyAt, forceEmpty,
        expectedPages: 1, buildErrSnapshot: [], buildWarnSnapshot: [],
      }] }]
    }
    await run({ root, name, lifecycle, source, base, older, newer, durable, baseHash, notices, direct, instance, reports })
  } finally {
    setBuildReporter(direct)
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
}

test('a worker defers final history recording and announces no premature hash', async () => {
  await scenario(async ({ name, older, durable, baseHash, notices, direct }) => {
    const requests = []
    setBuildReporter({ ...direct, finalizeBuildVersion: (project, details) => { requests.push({ project, details }) } })
    const result = await finalizeBuildVersion({ name, sourceRevision: older, acceptSeq: 2, expectedPages: 1 })
    assert.equal(result.deferred, true)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].project, name)
    assert.equal(requests[0].details.sourceRevision, older)
    assert.equal(Number.isFinite(requests[0].details.svgsReadyAt), true)
    assert.equal(git(durable, 'rev-parse', 'HEAD'), baseHash)
    assert.deepEqual(notices, [])
  })
})

test('publication timing separates history preparation, versioning and the post-version tail', async t => {
  const timingRecords = []
  const originalLog = console.log.bind(console)
  t.mock.method(console, 'log', (...args) => {
    const line = args.join(' ')
    if (line.startsWith('[build-publication-timing] ')) timingRecords.push(JSON.parse(line.slice('[build-publication-timing] '.length)))
    originalLog(...args)
  })
  await scenario(async ({ name, older, instance, reports }) => {
    const reporter = getBuildReporter()
    setBuildReporter({ ...reporter, writeSentinel: async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 35))
      return reporter.writeSentinel(...args)
    } })
    const requests = reports(older, 2, Date.now())
    requests[0].args[1].timings = { startedAt: new Date().toISOString() }
    requests.push({ method: 'timingTailControl', args: [] })
    const result = await publishBuildInstance(name, older, 2, instance('timed', 'older accepted text'), requests, ['source'], {
      timingTailControl: async () => { await new Promise(resolve => setTimeout(resolve, 35)) },
    })
    assert.equal(result.published, true)
    assert.equal(timingRecords.length, 1)
    const record = timingRecords[0]
    assert.equal(record.acceptSeq, 2)
    assert.equal(record.versionSteps.length, 1)
    const v = record.versionSteps[0]
    assert.ok(v.historyPrepEnd >= v.historyPrepStart)
    assert.ok(v.versionerEntry >= v.historyPrepEnd)
    assert.ok(v.versionerReturn - v.versionerEntry >= 30, 'positive sentinel-delay control')
    assert.ok(record.offsetsMs.reportsEnd - v.versionerReturn >= 30, 'post-version work must not disappear into versioner')
    assert.equal(v.completedAt, result.timings.completedAt)
    const completionOffset = Date.parse(v.completedAt) - Date.parse(record.enteredAt)
    assert.ok(completionOffset >= v.versionerEntry - 2)
    assert.ok(completionOffset <= v.versionerReturn + 2)
    assert.ok(record.offsetsMs.return > completionOffset + 25)
  })
})

test('older-first concurrent publication records both eligible versions on the retained chain', async () => {
  await scenario(async ({ name, older, newer, durable, baseHash, notices, instance, reports }) => {
    const oldInput = instance('older-input', 'older accepted text')
    const newInput = instance('newer-input', 'newer accepted text')
    const results = await Promise.all([
      publishBuildInstance(name, older, 2, oldInput, reports(older, 2, 1000), ['source'], {}),
      publishBuildInstance(name, newer, 3, newInput, reports(newer, 3, 2000), ['source'], {}),
    ])
    assert.equal(results.every(result => result.published), true)
    const hashes = notices.filter(event => event.type === 'sentinel').map(event => event.patch.commitHash)
    assert.equal(hashes.length, 2)
    assert.equal(git(durable, 'show', `${hashes[0]}:main.qmd`), 'older accepted text')
    assert.equal(git(durable, 'show', `${hashes[1]}:main.qmd`), 'newer accepted text')
    git(durable, 'merge-base', '--is-ancestor', baseHash, hashes[0])
    git(durable, 'merge-base', '--is-ancestor', hashes[0], hashes[1])
    assert.equal((await currentVersion(name)).hash, hashes[1])
  })
})

test('newer-first concurrent publication refuses stale source before any old version is recorded', async () => {
  await scenario(async ({ name, older, newer, durable, baseHash, notices, instance, reports }) => {
    const results = await Promise.all([
      publishBuildInstance(name, newer, 3, instance('newer-input', 'newer accepted text'), reports(newer, 3, 2000), ['source'], {}),
      publishBuildInstance(name, older, 2, instance('older-input', 'older accepted text'), reports(older, 2, 1000), ['source'], {}),
    ])
    assert.equal(results[0].published, true)
    assert.equal(results[1].stale, true)
    const sentinels = notices.filter(event => event.type === 'sentinel')
    assert.equal(sentinels.length, 1)
    assert.equal(sentinels[0].patch.sourceRevision, newer)
    const tip = git(durable, 'rev-parse', 'HEAD')
    assert.equal(git(durable, 'show', `${tip}:main.qmd`), 'newer accepted text')
    assert.equal(git(durable, 'rev-parse', `${tip}^`), baseHash)
  })
})

test('repeated finalization including a forced drain commit is harmless', async () => {
  await scenario(async ({ name, older, durable, notices, instance, reports }) => {
    const input = instance('input', 'older accepted text')
    const requests = [...reports(older, 2, 1000), ...reports(older, 2, 2000, true)]
    await publishBuildInstance(name, older, 2, input, requests, ['source'], {})
    const tip = git(durable, 'rev-parse', 'HEAD')
    const count = git(durable, 'rev-list', '--count', 'HEAD')
    const committedNotices = notices.filter(event => event.type === 'version-committed').length
    assert.equal(committedNotices, 2, 'the initial snapshot and the forced drain commit both occurred')
    await publishBuildInstance(name, older, 2, input, requests, ['source'], {})
    assert.equal(git(durable, 'rev-parse', 'HEAD'), tip)
    assert.equal(git(durable, 'rev-list', '--count', 'HEAD'), count)
    assert.equal(notices.filter(event => event.type === 'version-committed').length, committedNotices)
  })
})

test('a finalization request must belong to the publication project and source revision', async () => {
  await scenario(async ({ name, source, base, older, newer, durable, baseHash, notices, instance, reports }) => {
    const input = instance('input', 'older accepted text')
    await assert.rejects(publishBuildInstance(name, older, 2, input, reports(newer, 2, 1000), ['source'], {}), /does not belong/)
    const wrongProject = reports(older, 2, 1000)
    wrongProject[0].args[0] = 'another-project'
    await assert.rejects(publishBuildInstance(name, older, 2, input, wrongProject, ['source'], {}), /does not belong/)
    assert.equal(await source.head(name), base)
    assert.equal(git(durable, 'rev-parse', 'HEAD'), baseHash)
    assert.deepEqual(notices, [])
  })
})

test('snapshot failure reports the accepted-publication stage and exposes no version success', async () => {
  await scenario(async ({ name, lifecycle, older, durable, baseHash, notices, instance, reports }) => {
    const input = instance('input', 'older accepted text')
    // 805b6ee278 (2026-10-24) deliberately skips files that vanish during
    // copying. Force an actual Git snapshot failure, preserving that contract.
    writeFileSync(join(durable, '.git', 'index.lock'), '')
    await assert.rejects(publishBuildInstance(name, older, 2, input, reports(older, 2, 1000), ['source'], {}), /index\.lock/)
    assert.equal(git(durable, 'rev-parse', 'HEAD'), baseHash)
    assert.deepEqual(notices, [])
    const row = lifecycle.listRevisionLifecycles(name).find(row => row.sourceRevision === older)
    assert.equal(row.version.state, 'version_failed')
    assert.equal(row.build.state, 'build_failed')
    assert.equal(row.build.result.stage, 'after-head-advanced')
  })
})

test('snapshot recording rechecks its expected accepted tip under the existing lock', async () => {
  await scenario(async ({ name, older, durable, baseHash, instance }) => {
    const input = instance('input', 'older accepted text')
    await assert.rejects(commitSnapshot(name, older, { snapshotSourceDir: join(input, 'source'), expectedHistoryHead: 'a'.repeat(40) }), /History tip changed before recording/)
    assert.equal(git(durable, 'rev-parse', 'HEAD'), baseHash)
    assert.equal(readFileSync(join(durable, 'main.qmd'), 'utf8'), 'retained text')
  })
})

test('old workers without a finalization request remain compatible without repaired-history credit', async () => {
  await scenario(async ({ name, older, durable, baseHash, instance }) => {
    const result = await publishBuildInstance(name, older, 2, instance('input', 'older accepted text'), [], ['source'], {})
    assert.equal(result.published, true)
    assert.equal(git(durable, 'rev-parse', 'HEAD'), baseHash)
  })
})
