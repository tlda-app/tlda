import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { publishBuildInstance } from './build-dispatch.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore, updateProject } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { closeAllRooms, getRecord, initSyncRooms, putShape } from './sync-rooms.mjs'
import { DOC_VERSION_SENTINEL_ID, writeSentinel } from './sentinel.mjs'

function instance(root, name, text) {
  const project = join(root, name)
  mkdirSync(join(project, 'source'), { recursive: true })
  mkdirSync(join(project, 'output'), { recursive: true })
  writeFileSync(join(project, 'source', 'main.md'), `${text} source`)
  writeFileSync(join(project, 'output', 'artifact.txt'), text)
  // The end-assembly marker: every full publish below claims a complete
  // render, so the fixture carries what a complete render writes. Tests for
  // marker-less trees remove it explicitly.
  writeFileSync(join(project, 'output', 'page-info.json'), JSON.stringify([{ file: 'artifact.txt' }]))
  writeFileSync(join(project, 'build.log'), `${text} log`)
  return project
}

test('publication advances the shared head monotonically and a late ancestor publishes nothing', async t => {
  const timingRecords = []
  const originalLog = console.log.bind(console)
  t.mock.method(console, 'log', (...args) => {
    const line = args.join(' ')
    if (line.startsWith('[build-publication-timing] ')) timingRecords.push(JSON.parse(line.slice('[build-publication-timing] '.length)))
    originalLog(...args)
  })
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-publish-'))
  const oldRoot = mkdtempSync(join(tmpdir(), 'tlda-build-old-'))
  const newRoot = mkdtempSync(join(tmpdir(), 'tlda-build-new-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name, { context: { referencedRoots: ['main.md'] } })
    const git = await lifecycle.gitRepository()
    const oldRevision = await git.acceptRevision({
      project: name,
      files: [{ path: 'main.md', content: 'old source' }],
      message: 'shared base',
    })
    await git.advanceHead(name, oldRevision, null)
    const newerRevision = await git.acceptRevision({
      project: name,
      parent: oldRevision,
      files: [{ path: 'main.md', content: 'new source' }],
      message: 'new proposal',
    })
    const oldProject = instance(oldRoot, name, 'old artifact')
    const newProject = instance(newRoot, name, 'new artifact')

    assert.equal(readFileSync(join(oldProject, 'output', 'artifact.txt'), 'utf8'), 'old artifact')
    assert.equal(readFileSync(join(newProject, 'output', 'artifact.txt'), 'utf8'), 'new artifact')

    const published = await publishBuildInstance(name, newerRevision, null, newProject, [])
    assert.equal(published.published, true)
    assert.equal(await git.head(name), newerRevision)
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'new artifact')
    assert.equal(readFileSync(join(root, name, 'build.log'), 'utf8'), 'new artifact log')
    assert.equal(readFileSync(join(root, name, 'source', 'main.md'), 'utf8'), 'new artifact source')

    const stale = await publishBuildInstance(name, oldRevision, null, oldProject, [])
    assert.equal(stale.published, false)
    assert.equal(stale.stale, true)
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'new artifact')
    assert.equal(readFileSync(join(root, name, 'source', 'main.md'), 'utf8'), 'new artifact source')
    assert.equal(timingRecords.length, 2, 'one record per successful or stale attempt')
    const [success, refused] = timingRecords
    assert.equal(success.sourceRevision, newerRevision)
    assert.equal(success.outcome, 'published')
    assert.equal(success.offsetsMs.entry, 0)
    const ordered = ['lockAcquired', 'initialRevisionChecksEnd', 'transactionCloneStart', 'transactionCloneEnd',
      'revisionChecksEnd', 'assetPlanStart', 'assetPlanEnd', 'swapStart', 'swapEnd', 'headAdvanceStart',
      'headAdvanced', 'admissionRecorded', 'reportsEnd', 'cleanupStart', 'cleanupEnd', 'return']
    let last = 0
    for (const key of ordered) {
      assert.equal(typeof success.offsetsMs[key], 'number', key)
      assert.ok(success.offsetsMs[key] >= last, key)
      last = success.offsetsMs[key]
    }
    assert.equal(refused.sourceRevision, oldRevision)
    assert.equal(refused.offsetsMs.transactionCloneStart, null, 'a skipped phase is not a zero-duration phase')
    assert.equal(refused.offsetsMs.headAdvanced, null)
    assert.ok(refused.offsetsMs.return >= refused.offsetsMs.lockAcquired)

  } finally {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
    rmSync(oldRoot, { recursive: true, force: true })
    rmSync(newRoot, { recursive: true, force: true })
  }
})

// A build whose changed files are outside the tree the render reads never runs
// the render, so its instance has the EMPTY `output/` that
// materializeBuildInstance creates. Publishing that instance with the default
// item set copies the empty directory over the live one and blanks the
// document — and takes `relevant-files.json` with it, so the NEXT push reads
// `no-relevant-files-yet`, renders, and puts everything back. That self-repair
// is what would have made this intermittent instead of obvious.
//
// The second half of this test is the counterfactual: it does the same publish
// with the default set and asserts the destruction actually happens, so the
// first half cannot pass for a reason other than the one claimed.
test('a source-only publication advances the head without touching the published render', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-source-only-'))
  const builtRoot = mkdtempSync(join(tmpdir(), 'tlda-build-so-built-'))
  const skippedRoot = mkdtempSync(join(tmpdir(), 'tlda-build-so-skipped-'))
  const wipeRoot = mkdtempSync(join(tmpdir(), 'tlda-build-so-wipe-'))
  const name = 'paper'
  initSyncRooms(root, { evictIdleRooms: false })
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()

    const rendered = await git.acceptRevision({
      project: name, files: [{ path: 'main.md', content: 'rendered source' }], message: 'rendered',
    })
    await publishBuildInstance(name, rendered, 1, instance(builtRoot, name, 'the render'), [])
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'the render')

    const roomName = `doc-${name}`
    const live = {
      id: 'shape:live-notes', typeName: 'shape', type: 'html-page',
      parentId: 'page:page', index: 'a1', x: 120, y: -340, rotation: 0,
      isLocked: true, opacity: 1,
      props: { w: 800, h: 15431, source: 'notes.md', url: '/docs/paper/notes.html?t=17&view=wide?section=2#section%20one' },
      meta: { temporaryMarkdownColumn: true, materializedDoc: name, materializedFile: 'notes.html', owner: 'reader' },
    }
    const alias = {
      ...live, id: 'shape:live-alias', props: { ...live.props, url: '/docs/paper/index.html' },
      meta: { ...live.meta, materializedFile: 'index.html', sharedDocPath: 'notes.md' },
    }
    const untouched = [
      { ...live, id: 'shape:pinned', props: { ...live.props, url: '/docs/paper/history/shadow-1234567/quarto/notes.html#section' } },
      { ...live, id: 'shape:unchanged', props: { ...live.props, source: 'main.md', url: '/docs/paper/main.html' }, meta: { ...live.meta, materializedFile: 'main.html' } },
      { ...live, id: 'shape:other-project', props: { ...live.props, url: '/docs/other/notes.html' }, meta: { ...live.meta, materializedDoc: 'other' } },
      { ...live, id: 'shape:deck', meta: { ...live.meta, temporaryMarkdownColumn: false } },
      { ...live, id: 'shape:external', props: { ...live.props, url: 'https://example.com/docs/paper/notes.html' } },
    ]
    for (const shape of [live, alias, ...untouched]) await putShape(roomName, shape)
    await writeSentinel(roomName, { commitHash: 'rendered', sourceRevision: rendered, acceptSeq: 1 })
    const sentinel = await getRecord(roomName, DOC_VERSION_SENTINEL_ID)

    // The next revision changes only a file the render never reads.
    const notes = await git.acceptRevision({
      project: name,
      parent: rendered,
      files: [{ path: 'main.md', content: 'rendered source' }, { path: 'notes.md', content: 'unread' }],
      message: 'edit outside the tree',
    })
    // No render ran, so the instance carries source and an empty output.
    const skipped = join(skippedRoot, name)
    mkdirSync(join(skipped, 'source'), { recursive: true })
    mkdirSync(join(skipped, 'output'), { recursive: true })
    writeFileSync(join(skipped, 'source', 'main.md'), 'rendered source')
    writeFileSync(join(skipped, 'source', 'notes.md'), 'unread')

    const result = await publishBuildInstance(name, notes, 2, skipped, [], ['source'])
    assert.equal(result.published, true)
    assert.equal(await git.head(name), notes, 'the head must advance or the push is stranded')
    assert.equal(readFileSync(join(root, name, 'source', 'notes.md'), 'utf8'), 'unread',
      'the pushed file must reach the live source tree')
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'the render',
      'the published render must survive a build that did not render')
    assert.equal(lifecycle.listRevisionLifecycles(name).find(item => item.sourceRevision === notes)?.build?.state,
      'not_required', 'a revision that did not render must not record itself as built')

    assert.notEqual((await getRecord(roomName, alias.id)).props.url, alias.props.url,
      'a linked index.html follows its identified source even if their basenames differ')
    const refreshed = await getRecord(roomName, live.id)
    const refreshUrl = new URL(refreshed.props.url, 'https://example.invalid')
    assert.match(refreshUrl.searchParams.get('_tldaReload'), /^\d+$/,
      'the existing column must receive the reload token after its source publishes')
    assert.equal(refreshUrl.searchParams.get('t'), '17')
    assert.equal(refreshUrl.searchParams.get('view'), 'wide?section=2')
    assert.equal(refreshUrl.hash, '#section%20one')
    assert.deepEqual({ ...refreshed, props: { ...refreshed.props, url: live.props.url } }, live,
      'refresh must preserve the existing shape, lock, metadata and geometry')
    for (const shape of untouched) assert.deepEqual(await getRecord(roomName, shape.id), shape)
    assert.deepEqual(await getRecord(roomName, DOC_VERSION_SENTINEL_ID), sentinel,
      'source-only refresh must not advance the compiled build identity')

    // Counterfactual, closed 2026-09-29: the same publication with the default
    // item set used to wipe the live render — an empty staged output swapped
    // wholesale over it. The end-assembly-marker refusal now stops exactly
    // that: staged lacks page-info.json while live has it, so it refuses and
    // the render survives. The ['source'] argument above is still what saves
    // the render for the skip path; this half pins the backstop behind it.
    const wiped = join(wipeRoot, name)
    mkdirSync(join(wiped, 'source'), { recursive: true })
    mkdirSync(join(wiped, 'output'), { recursive: true })
    writeFileSync(join(wiped, 'source', 'main.md'), 'rendered source')
    const after = await git.acceptRevision({
      project: name, parent: notes, files: [{ path: 'main.md', content: 'rendered source' }], message: 'default set',
    })
    const refused = await publishBuildInstance(name, after, 3, wiped, [])
    assert.equal(refused.published, false)
    assert.equal(refused.refused, true)
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'the render',
      'a marker-less full publish must refuse rather than wipe the live render')
    assert.deepEqual(await getRecord(roomName, live.id), refreshed,
      'a refused publication must not refresh the column')

    // The actual source-only deletion does publish and must invalidate the
    // old open page too; a late ancestor must then leave that URL alone.
    const removed = await publishBuildInstance(name, after, 3, wiped, [], ['source'])
    assert.equal(removed.published, true)
    const deletedPage = await getRecord(roomName, live.id)
    assert.notEqual(deletedPage.props.url, refreshed.props.url)
    const stale = await publishBuildInstance(name, notes, 2, skipped, [], ['source'])
    assert.equal(stale.published, false)
    assert.deepEqual(await getRecord(roomName, live.id), deletedPage)

    const rebuilt = await git.acceptRevision({
      project: name, parent: after, message: 'render and edit a linked Markdown column',
      files: [{ path: 'main.md', content: 'rendered source' }, { path: 'notes.md', content: 'visible after render' }],
    })
    instance(wipeRoot, name, 'new render')
    writeFileSync(join(wiped, 'source', 'main.md'), 'rendered source')
    writeFileSync(join(wiped, 'source', 'notes.md'), 'visible after render')
    const full = await publishBuildInstance(name, rebuilt, 4, wiped, [])
    assert.equal(full.published, true)
    const latest = await getRecord(roomName, live.id)
    assert.notEqual(latest.props.url, deletedPage.props.url, 'the open linked column must follow a render-producing publication')
    for (const shape of untouched) assert.deepEqual(await getRecord(roomName, shape.id), shape)
  } finally {
    closeAllRooms()
    await closeProjectStore()
    for (const dir of [root, builtRoot, skippedRoot, wipeRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

// The swap moves every replaced item aside whether or not it was staged, so an
// item missing from the instance is a silent deletion rather than a no-op.
// `source` and `output` have no other copy, so their absence must stop the
// publication. This is unreachable today — materializeBuildInstance always
// creates both — and is asserted so it stays that way.
test('an instance missing source or output refuses to publish rather than deleting it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-absent-'))
  const partialRoot = mkdtempSync(join(tmpdir(), 'tlda-build-partial-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const first = await git.acceptRevision({
      project: name, files: [{ path: 'main.md', content: 'source' }], message: 'first',
    })
    await publishBuildInstance(name, first, 1, instance(partialRoot, name, 'the render'), [])
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'the render')

    const next = await git.acceptRevision({
      project: name, parent: first, files: [{ path: 'main.md', content: 'edited' }], message: 'next',
    })
    // An instance carrying source but no output, published with the default set.
    const noOutput = join(mkdtempSync(join(tmpdir(), 'tlda-build-no-output-')), name)
    mkdirSync(join(noOutput, 'source'), { recursive: true })
    writeFileSync(join(noOutput, 'source', 'main.md'), 'edited')
    await assert.rejects(
      () => publishBuildInstance(name, next, 2, noOutput, []),
      /has no output to publish/)
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'the render',
      'the refused publication must leave the render where it was')

    // And the same for source.
    const noSource = join(mkdtempSync(join(tmpdir(), 'tlda-build-no-source-')), name)
    mkdirSync(join(noSource, 'output'), { recursive: true })
    await assert.rejects(
      () => publishBuildInstance(name, next, 2, noSource, []),
      /has no source to publish/)
    // What the first publication installed — the INSTANCE's source, not the
    // revision's, which is why this is the helper's text rather than 'source'.
    assert.equal(readFileSync(join(root, name, 'source', 'main.md'), 'utf8'), 'the render source',
      'the refused publication must leave the source where it was')
  } finally {
    await closeProjectStore()
    for (const dir of [root, partialRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

test('first publication installs public source and records its authoritative revision status', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-first-publish-'))
  const instanceRoot = mkdtempSync(join(tmpdir(), 'tlda-build-first-instance-'))
  const name = 'new-paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const revision = await git.acceptRevision({
      project: name,
      files: [{ path: 'main.md', content: '# visible' }],
      message: 'first proposal',
    })
    const built = instance(instanceRoot, name, 'first artifact')
    writeFileSync(join(built, 'source', 'main.md'), '# visible')
    writeFileSync(join(built, 'output', 'index.html'), '<h1>visible</h1>')

    const result = await publishBuildInstance(name, revision, 1, built, [])
    assert.equal(result.published, true)
    assert.equal(readFileSync(join(root, name, 'source', 'main.md'), 'utf8'), '# visible')
    assert.equal(readFileSync(join(root, name, 'output', 'index.html'), 'utf8'), '<h1>visible</h1>')
    assert.deepEqual(projectRevisionStatus(lifecycle.listRevisionLifecycles(name)), {
      status: 'success', phase: null, sourceRevision: revision, acceptSeq: 1,
      build: lifecycle.listRevisionLifecycles(name)[0].build,
      version: undefined, mirror: undefined,
    })
  } finally {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
    rmSync(instanceRoot, { recursive: true, force: true })
  }
})

test('publication keeps relative source and output symlinks relative', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-relative-links-'))
  const instanceRoot = mkdtempSync(join(tmpdir(), 'tlda-build-relative-links-instance-'))
  const name = 'course'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const revision = await git.acceptRevision({
      project: name,
      files: [{ path: 'index.qmd', content: 'lectures/lecture.qmd' }],
      message: 'relative-link publication',
    })
    const built = instance(instanceRoot, name, 'relative links')
    mkdirSync(join(built, 'source', 'lectures'), { recursive: true })
    writeFileSync(join(built, 'source', 'lectures', 'lecture.qmd'), '# Lecture')
    writeFileSync(join(built, 'output', 'lecture.html'), '<h1>Lecture</h1>')
    writeFileSync(join(built, 'source', 'index.qmd'), 'placeholder')
    writeFileSync(join(built, 'output', 'index.html'), 'placeholder')
    unlinkSync(join(built, 'source', 'index.qmd'))
    unlinkSync(join(built, 'output', 'index.html'))
    symlinkSync('lectures/lecture.qmd', join(built, 'source', 'index.qmd'))
    symlinkSync('lecture.html', join(built, 'output', 'index.html'))

    await publishBuildInstance(name, revision, 1, built, [])

    assert.equal(readlinkSync(join(root, name, 'source', 'index.qmd')), 'lectures/lecture.qmd')
    assert.equal(readlinkSync(join(root, name, 'output', 'index.html')), 'lecture.html')
  } finally {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
    rmSync(instanceRoot, { recursive: true, force: true })
  }
})

// Every exit from `publishBuildInstance` except the successful one used to
// write nothing at all. A build could render, publish into its instance, fail
// the swap, roll back correctly -- and leave the revision's `build` phase
// `pending`, so `projectRevisionStatus` reported the project `building`
// FOREVER. On 2026-09-20 that was live on the course for four hours, and the
// only way to learn otherwise was to notice that the stored record said
// success while the derived status said building.
test('a publication refused as stale records that it was superseded, and why', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-stale-record-'))
  const newRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-stale-new-'))
  const oldRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-stale-old-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name, { context: { referencedRoots: ['main.md'] } })
    const git = await lifecycle.gitRepository()
    const older = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'old' }], message: 'base' })
    await git.advanceHead(name, older, null)
    const newer = await git.acceptRevision({ project: name, parent: older, files: [{ path: 'main.md', content: 'new' }], message: 'next' })

    await publishBuildInstance(name, newer, 2, instance(newRoot, name, 'new'), [])
    const stale = await publishBuildInstance(name, older, 1, instance(oldRoot, name, 'old'), [])
    assert.equal(stale.published, false)

    const row = lifecycle.listRevisionLifecycles(name).find(r => r.sourceRevision === older)
    assert.equal(row.build.state, 'superseded', 'a refused publication must not be left pending')
    // The REASON, not just the state. A record saying it failed without saying
    // why leaves the next reader comparing endpoints, which is how four hours
    // went.
    assert.match(row.build.result.reason, /not an ancestor|head moved/)
    assert.equal(row.build.result.ok, false)
  } finally {
    await closeProjectStore()
    for (const dir of [root, newRoot, oldRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

test('a publication that throws mid-swap records the failure, its reason and its stage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-throw-record-'))
  const instanceRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-throw-inst-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name, { context: { referencedRoots: ['main.md'] } })
    const git = await lifecycle.gitRepository()
    const revision = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'only' }], message: 'base' })

    // An item the instance does not carry: the swap throws part-way, which is
    // the shape of the real failure -- correct about the bytes, and previously
    // mute about having happened.
    await assert.rejects(
      publishBuildInstance(name, revision, 1, instance(instanceRoot, name, 'only'), [], ['output', 'not-a-thing']),
      /no not-a-thing to publish/,
    )

    const row = lifecycle.listRevisionLifecycles(name).find(r => r.sourceRevision === revision)
    assert.equal(row.build.state, 'build_failed', 'a rolled-back publication must not be left pending')
    assert.match(row.build.result.reason, /not-a-thing/, 'and it must carry the reason it died of')
    assert.equal(row.build.result.stage, 'rolled-back', 'and say whether the swap was undone')
    assert.equal(projectRevisionStatus(lifecycle.listRevisionLifecycles(name)).status, 'error')
  } finally {
    await closeProjectStore()
    for (const dir of [root, instanceRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

test('publication carries the revision actor from commit trailers into the journal row', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-publish-actor-'))
  const instanceRoot = mkdtempSync(join(tmpdir(), 'tlda-build-actor-instance-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name, { context: { referencedRoots: ['main.md'] } })
    const git = await lifecycle.gitRepository()
    const revision = await git.acceptRevision({
      project: name,
      files: [{ path: 'main.md', content: 'actor source' }],
      message: 'stamped proposal\n\nTlda-Actor: fleet:agent-1\nTlda-Daemon: mini:testing',
    })
    // The queue admits first and knows no actor; publish fills it in.
    lifecycle.recordRevisionAdmission(name, revision, 3)
    const before = lifecycle.listRevisionLifecycles(name).find(r => r.sourceRevision === revision)
    assert.equal(before.actor, null)
    assert.equal(before.actorUnknown, null)
    const published = await publishBuildInstance(name, revision, 3, instance(instanceRoot, name, 'actor artifact'), [])
    assert.equal(published.published, true)
    const after = lifecycle.listRevisionLifecycles(name).find(r => r.sourceRevision === revision)
    assert.equal(after.actor, 'fleet:agent-1')
    assert.equal(after.actorDaemon, 'mini:testing')
    assert.equal(after.actorUnknown, null)
  } finally {
    await closeProjectStore()
    for (const dir of [root, instanceRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

test('publication marks a trailerless revision as predating recording', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-publish-predates-'))
  const instanceRoot = mkdtempSync(join(tmpdir(), 'tlda-build-predates-instance-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name, { context: { referencedRoots: ['main.md'] } })
    const git = await lifecycle.gitRepository()
    const revision = await git.acceptRevision({
      project: name,
      files: [{ path: 'main.md', content: 'old source' }],
      message: 'a commit from before trailers existed',
    })
    const published = await publishBuildInstance(name, revision, 1, instance(instanceRoot, name, 'old artifact'), [])
    assert.equal(published.published, true)
    const row = lifecycle.listRevisionLifecycles(name).find(r => r.sourceRevision === revision)
    assert.equal(row.actor, null)
    assert.equal(row.actorUnknown, 'predates-recording')
  } finally {
    await closeProjectStore()
    for (const dir of [root, instanceRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

// The qmd render queue publishes each unit before the next renders: the same
// growing instance, published N times for one revision with the partial item
// set `['output', 'build.log']`, then once more in full at the end. Three
// properties have to hold or the queue cannot work: a repeated publication of
// the revision the head already points at must succeed (a commit is its own
// ancestor — if the ancestor check ever reads self-ancestry as stale, every
// unit after the first refuses and the queue stops after one page); served
// bytes must progress with each publication; and a publication for a revision
// the head has moved past must refuse, which is the signal the queue uses to
// stop draining a book nobody publishes.
test('per-unit partial publications progress one revision and refuse once superseded', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-per-unit-'))
  const growingRoot = mkdtempSync(join(tmpdir(), 'tlda-build-per-unit-growing-'))
  const winnerRoot = mkdtempSync(join(tmpdir(), 'tlda-build-per-unit-winner-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const base = await git.acceptRevision({
      project: name, files: [{ path: 'main.md', content: 'base' }], message: 'base',
    })
    await publishBuildInstance(name, base, 1, instance(growingRoot, name, 'base'), [])

    const queued = await git.acceptRevision({
      project: name, parent: base, files: [{ path: 'main.md', content: 'queued' }], message: 'queued',
    })
    const growing = join(growingRoot, name)
    // Unit one lands in the instance; the first partial publication serves it.
    // It does not move the head: a sourceless publication is partial by
    // construction, and the head advances only when a full publication lands
    // (c2ca6721f, 2026-10-02, replaced the old advance-on-first-unit).
    writeFileSync(join(growing, 'output', 'unit-one.html'), 'unit one')
    const first = await publishBuildInstance(name, queued, 2, growing, [], ['output', 'build.log'])
    assert.equal(first.published, true)
    assert.equal(await git.head(name), base, 'a partial publication leaves the head where it was')
    assert.equal(readFileSync(join(root, name, 'output', 'unit-one.html'), 'utf8'), 'unit one')
    assert.equal(readFileSync(join(root, name, 'source', 'main.md'), 'utf8'), 'base source',
      'a partial publication must not advance source mid-queue')

    // Unit two joins the same instance; the repeat publication for the SAME
    // revision must succeed — this is the load-bearing assertion, the one the
    // whole queue stands on.
    writeFileSync(join(growing, 'output', 'unit-two.html'), 'unit two')
    const second = await publishBuildInstance(name, queued, 2, growing, [], ['output', 'build.log'])
    assert.equal(second.published, true, 'repeating the head revision must publish, not refuse as stale')
    assert.equal(readFileSync(join(root, name, 'output', 'unit-two.html'), 'utf8'), 'unit two')
    assert.equal(readFileSync(join(root, name, 'output', 'unit-one.html'), 'utf8'), 'unit one',
      'an earlier unit must survive a later unit publishing over it')

    // A newer revision wins the race with a full publication; the queued
    // revision's next unit then refuses, and the queue stops on that refusal.
    const winner = await git.acceptRevision({
      project: name, parent: queued, files: [{ path: 'main.md', content: 'winner' }], message: 'winner',
    })
    await publishBuildInstance(name, winner, 3, instance(winnerRoot, name, 'winner'), [])
    assert.equal(await git.head(name), winner)
    writeFileSync(join(growing, 'output', 'unit-three.html'), 'unit three')
    const stale = await publishBuildInstance(name, queued, 2, growing, [], ['output', 'build.log'])
    assert.equal(stale.published, false, 'a revision the head moved past must refuse so the queue stops')
  } finally {
    await closeProjectStore()
    for (const dir of [root, growingRoot, winnerRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

// 2026-09-29: a full publish whose staged tree never reached end assembly
// swapped over a manifested live tree and gutted the book in one move.
// `output/page-info.json` is written only by terminal assembly, so live
// having it while staged lacks it is a regression, and it refuses.
test('a full publish that would remove the end-assembly marker refuses and leaves live untouched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-thin-refuse-'))
  const goodRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-thin-good-'))
  const thinRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-thin-thin-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const base = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'base' }], message: 'base' })
    const good = await publishBuildInstance(name, base, 1, instance(goodRoot, name, 'good'), [])
    assert.equal(good.published, true)
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'good')

    const thinRev = await git.acceptRevision({ project: name, parent: base, files: [{ path: 'main.md', content: 'thin' }], message: 'thin' })
    const thin = join(thinRoot, name)
    instance(thinRoot, name, 'thin')
    unlinkSync(join(thin, 'output', 'page-info.json'))
    const refused = await publishBuildInstance(name, thinRev, 2, thin, [])
    assert.equal(refused.published, false)
    assert.equal(refused.refused, true)
    assert.match(refused.reason, /never reached end assembly/)
    assert.equal(await git.head(name), base, 'a refused publish must not advance the head')
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'good', 'a refused publish must not touch live')
    assert.ok(existsSync(join(root, name, 'output', 'page-info.json')), 'the live marker must survive the refusal')

    const row = lifecycle.listRevisionLifecycles(name).find(r => r.sourceRevision === thinRev)
    assert.equal(row.build.state, 'build_failed')
    assert.equal(row.build.result.ok, false)
    assert.equal(row.build.result.refused, true)
  } finally {
    await closeProjectStore()
    for (const dir of [root, goodRoot, thinRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

// A project whose main document changed from Markdown to LaTeX keeps the
// Markdown-era marker live, and LaTeX never writes one. Its complete build
// publishes and replaces the old output whole; the same marker-less tree
// under a Markdown format still refuses.
test('a full publish after a change to LaTeX publishes without the marker', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-format-change-'))
  const goodRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-format-md-'))
  const texRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-format-tex-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const base = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'base' }], message: 'base' })
    assert.equal((await publishBuildInstance(name, base, 1, instance(goodRoot, name, 'markdown'), [])).published, true)

    const texRev = await git.acceptRevision({ project: name, parent: base, files: [{ path: 'main.tex', content: 'tex' }], message: 'tex' })
    const tex = join(texRoot, name)
    instance(texRoot, name, 'latex pages')
    unlinkSync(join(tex, 'output', 'page-info.json'))

    const asMarkdown = await publishBuildInstance(name, texRev, 2, tex, [])
    assert.equal(asMarkdown.refused, true, 'the control: under a marker-writing format the same tree refuses')

    await updateProject(name, { mainFile: 'main.tex', format: 'svg' })
    const published = await publishBuildInstance(name, texRev, 2, tex, [])
    assert.equal(published.published, true)
    assert.equal(await git.head(name), texRev)
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'latex pages')
    assert.equal(existsSync(join(root, name, 'output', 'page-info.json')), false, 'the Markdown-era marker goes with the output it described')
  } finally {
    await closeProjectStore()
    for (const dir of [root, goodRoot, texRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

// The exemption the rule above must not swallow: unit publishes carry no
// manifests by design (end-assembly work), and the queue stands on them
// succeeding. A marker-less unit tree publishes.
test('a unit publish without the marker still succeeds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-unit-exempt-'))
  const unitRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-unit-unit-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const base = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'base' }], message: 'base' })
    await git.advanceHead(name, base, null)
    const queued = await git.acceptRevision({ project: name, parent: base, files: [{ path: 'main.md', content: 'queued' }], message: 'queued' })
    const unit = join(unitRoot, name)
    instance(unitRoot, name, 'unit')
    unlinkSync(join(unit, 'output', 'page-info.json'))
    const first = await publishBuildInstance(name, queued, 2, unit, [], ['output', 'build.log'])
    assert.equal(first.published, true, 'units carry file bytes, not manifests; refusing them stops every queue at unit one')
    assert.equal(await git.head(name), base, 'a unit publication does not move the head')
  } finally {
    await closeProjectStore()
    for (const dir of [root, unitRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

// 2026-09-29: unit publishes swapped `output` wholesale, so unit one replaced
// the whole book with a one-document tree — stubs over chapters, decks/,
// figs/, manifests gone. A unit publish overlays: its bytes land, the
// live-only remainder stands. The unit tree here holds ONLY the new file —
// harsher than reality, where the instance accumulates — to pin the property
// under the weakest input.
test('a unit publish overlays its document and leaves live-only files standing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-unit-overlay-'))
  const baseRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-unit-base-'))
  const unitRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-unit-one-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const base = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'base' }], message: 'base' })
    const published = await publishBuildInstance(name, base, 1, instance(baseRoot, name, 'base'), [])
    assert.equal(published.published, true)

    const queued = await git.acceptRevision({ project: name, parent: base, files: [{ path: 'main.md', content: 'queued' }], message: 'queued' })
    const unit = join(unitRoot, name)
    mkdirSync(join(unit, 'output'), { recursive: true })
    writeFileSync(join(unit, 'output', 'unit-new.html'), 'unit new')
    writeFileSync(join(unit, 'build.log'), 'unit log')
    const first = await publishBuildInstance(name, queued, 2, unit, [], ['output', 'build.log'])
    assert.equal(first.published, true)
    assert.equal(await git.head(name), base, 'a unit publication does not move the head')
    assert.equal(readFileSync(join(root, name, 'output', 'unit-new.html'), 'utf8'), 'unit new')
    assert.equal(readFileSync(join(root, name, 'output', 'artifact.txt'), 'utf8'), 'base',
      'a unit publish must not delete live files its tree does not hold')
    assert.ok(existsSync(join(root, name, 'output', 'page-info.json')),
      'a unit publish must not remove the live marker')
  } finally {
    await closeProjectStore()
    for (const dir of [root, baseRoot, unitRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

// 2026-10-06: overlapping builds publish with stale seeds. Build B materializes
// (seeds) before build A publishes, so B's staged tree lacks A's
// `output/_assets/<buildId>/` tree — and the wholesale swap deleted it,
// unstyled every page older than the wipe (measured: 143s renders at ~60s
// cadence; an older tree serving 200 while a newer one 404d). The swap must
// preserve live `_assets` trees its staged tree does not hold, judged against
// what is on disk at swap time rather than what the seed carried.
test('a publish preserves live _assets trees newer than its own seed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-assets-preserve-'))
  const aRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-assets-a-'))
  const bRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-assets-b-'))
  const name = 'paper'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const revA = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'a' }], message: 'a' })
    await git.advanceHead(name, revA, null)
    const revB = await git.acceptRevision({ project: name, parent: revA, files: [{ path: 'main.md', content: 'b' }], message: 'b' })
    const aProject = instance(aRoot, name, 'a artifact')
    mkdirSync(join(aProject, 'output', '_assets', 'build-aaa'), { recursive: true })
    writeFileSync(join(aProject, 'output', '_assets', 'build-aaa', 'tippy.css'), 'a css')
    // Build B's staged tree was seeded before A published: its own tree only.
    const bProject = instance(bRoot, name, 'b artifact')
    mkdirSync(join(bProject, 'output', '_assets', 'build-bbb'), { recursive: true })
    writeFileSync(join(bProject, 'output', '_assets', 'build-bbb', 'tippy.css'), 'b css')

    const a = await publishBuildInstance(name, revA, null, aProject, [])
    assert.equal(a.published, true)
    assert.equal(readFileSync(join(root, name, 'output', '_assets', 'build-aaa', 'tippy.css'), 'utf8'), 'a css')

    const b = await publishBuildInstance(name, revB, null, bProject, [])
    assert.equal(b.published, true)
    assert.equal(readFileSync(join(root, name, 'output', '_assets', 'build-bbb', 'tippy.css'), 'utf8'), 'b css')
    assert.equal(readFileSync(join(root, name, 'output', '_assets', 'build-aaa', 'tippy.css'), 'utf8'), 'a css',
      'a publish must not delete live _assets trees its stale seed never carried')
  } finally {
    await closeProjectStore()
    for (const dir of [root, aRoot, bRoot]) rmSync(dir, { recursive: true, force: true })
  }
})

// Which live _assets trees a publish carries (2026-10-25). A tree the new
// output does not serve is carried for 24 h from the first publish that found
// it unserved (recorded in output/_assets-retention.json), a tree newer than
// every staged build is always carried, and nothing is dropped unless both
// page-infos name a time-keyed build id on every page. Ids are
// `<Date.now() base36>-<n>`.
const idAt = ms => `${ms.toString(36)}-1`
const DAY = 24 * 60 * 60 * 1000
function servedInstance(root, label, pages, { omit = [] } = {}) {
  const project = instance(root, label, `${label} artifact`)
  writeFileSync(join(project, 'output', 'page-info.json'), JSON.stringify(pages.map(([file, buildId]) => ({ file, build: { buildId } }))))
  for (const [, buildId] of pages) {
    if (omit.includes(buildId)) continue
    mkdirSync(join(project, 'output', '_assets', buildId), { recursive: true })
    writeFileSync(join(project, 'output', '_assets', buildId, 'tippy.css'), `${buildId} css`)
  }
  return project
}
async function carryFixture(t, label) {
  const root = mkdtempSync(join(tmpdir(), `tlda-publish-carry-${label}-`))
  const instances = mkdtempSync(join(tmpdir(), `tlda-publish-carry-${label}-inst-`))
  t.after(async () => {
    await closeProjectStore()
    for (const dir of [root, instances]) rmSync(dir, { recursive: true, force: true })
  })
  const name = 'deck'
  await initProjectStore(root)
  createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  let parent = null
  let count = 0
  const publish = async (pages, options = {}) => {
    const label = `build${count += 1}`
    const revision = await git.acceptRevision({ project: name, ...(parent ? { parent } : {}), files: [{ path: 'main.md', content: label }], message: label })
    if (!parent) await git.advanceHead(name, revision, null)
    const result = await publishBuildInstance(name, revision, null, servedInstance(instances, label, pages, options), [])
    assert.equal(result.published, true, `${label} must publish`)
    parent = revision
  }
  const output = join(root, name, 'output')
  const has = id => existsSync(join(output, '_assets', id, 'tippy.css'))
  const plant = id => { mkdirSync(join(output, '_assets', id), { recursive: true }); writeFileSync(join(output, '_assets', id, 'tippy.css'), `${id} css`) }
  // Back-date when a tree was first found unserved, instead of waiting a day.
  const age = (id, ms = DAY + 60_000) => {
    const file = join(output, '_assets-retention.json')
    const record = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { version: 1, superseded: {} }
    record.superseded[id] = Date.now() - ms
    writeFileSync(file, JSON.stringify(record))
  }
  return { publish, has, plant, age, output }
}
// Recent enough for every id to read as a build time.
const T0 = Date.parse('2026-10-20T00:00:00Z')

test('an old tab keeps loading: after A, B and C publish, A is still served from output', async t => {
  const { publish, has } = await carryFixture(t, 'abc')
  const [a, b, c] = [idAt(T0), idAt(T0 + 1000), idAt(T0 + 2000)]
  await publish([['decks/deck.html', a]])
  await publish([['decks/deck.html', b]])
  await publish([['decks/deck.html', c]])
  assert.equal(has(a), true, 'a tab still open on A can lazy-load from it')
  assert.equal(has(b), true)
  assert.equal(has(c), true)
})

test('a tree superseded for more than a day is dropped, and one superseded less is kept', async t => {
  const { publish, has, age } = await carryFixture(t, 'aged')
  const [a, b, c] = [idAt(T0), idAt(T0 + 1000), idAt(T0 + 2000)]
  await publish([['decks/deck.html', a]])
  await publish([['decks/deck.html', b]])
  age(a)
  age(b, DAY - 60_000)
  await publish([['decks/deck.html', c]])
  assert.equal(has(a), false, 'unserved for over a day: superseded')
  assert.equal(has(b), true, 'unserved for under a day: still carried')
})

test('a publish keeps a live tree newer than its own build: a concurrent publish', async t => {
  const { publish, has, plant, age } = await carryFixture(t, 'newer')
  await publish([['decks/deck.html', idAt(T0)]])
  plant(idAt(T0 + 5000))                           // published while this build rendered
  age(idAt(T0 + 5000))
  await publish([['decks/deck.html', idAt(T0 + 2000)]])
  assert.equal(has(idAt(T0 + 5000)), true, 'a tree newer than this build is not superseded by it')
})

test('in a multi-document project, a tree another live page served is kept', async t => {
  const { publish, has } = await carryFixture(t, 'multi')
  // Chapter two's build started first and published last: it is served with
  // an id older than the build that publishes next and does not name it.
  await publish([['one.html', idAt(T0)], ['two.html', idAt(T0 + 1000)]])
  await publish([['one.html', idAt(T0 + 2000)]])
  assert.equal(has(idAt(T0 + 1000)), true, 'chapter two still loads from its tree')
  assert.equal(has(idAt(T0)), true, "chapter one's previous tree stays for tabs open on it")
})

for (const [label, spoil] of [
  ['the live page-info cannot be read', ({ output }) => writeFileSync(join(output, 'page-info.json'), 'not json')],
  ['a live page names no build', ({ output }) => writeFileSync(join(output, 'page-info.json'), JSON.stringify([
    { file: 'decks/deck.html', build: { buildId: idAt(T0 + 1000) } }, { file: 'decks/other.html' },
  ]))],
]) {
  test(`a publish carries every live tree when ${label}`, async t => {
    const fixture = await carryFixture(t, 'spoiled')
    await fixture.publish([['decks/deck.html', idAt(T0 + 1000)]])
    fixture.plant(idAt(T0))
    fixture.age(idAt(T0))
    spoil(fixture)
    await fixture.publish([['decks/deck.html', idAt(T0 + 2000)]])
    assert.equal(fixture.has(idAt(T0)), true, 'without full provenance nothing may be judged superseded')
  })
}

test('a publish carries every live tree when the staged ids mix readable and unreadable', async t => {
  const { publish, has, plant, age } = await carryFixture(t, 'mixed')
  await publish([['one.html', idAt(T0 + 1000)]])
  plant(idAt(T0))
  age(idAt(T0))
  await publish([['one.html', idAt(T0 + 2000)], ['two.html', 'build-legacy']])
  assert.equal(has(idAt(T0)), true, 'an unreadable staged id leaves no basis for calling a tree superseded')
})

// Old versions are not served from output/: a pinned history page and its
// assets live in history/shadow-<hash>/, which a publication never touches.
test('a publish that drops superseded trees leaves historical pages and their assets alone', async t => {
  const { publish, has, plant, age, output } = await carryFixture(t, 'history')
  await publish([['decks/deck.html', idAt(T0 + 1000)]])
  plant(idAt(T0))
  age(idAt(T0))
  const historical = join(output, '..', 'history', 'shadow-abc1234', 'quarto')
  mkdirSync(join(historical, 'decks'), { recursive: true })
  mkdirSync(join(historical, '_assets', 'shadow-abc1234'), { recursive: true })
  writeFileSync(join(historical, 'decks', 'deck.html'), '<link href="../_assets/shadow-abc1234/a.css">')
  writeFileSync(join(historical, '_assets', 'shadow-abc1234', 'a.css'), 'old css')
  await publish([['decks/deck.html', idAt(T0 + 2000)]])
  assert.equal(has(idAt(T0)), false, 'the superseded tree was dropped')
  assert.equal(readFileSync(join(historical, 'decks', 'deck.html'), 'utf8'), '<link href="../_assets/shadow-abc1234/a.css">')
  assert.equal(readFileSync(join(historical, '_assets', 'shadow-abc1234', 'a.css'), 'utf8'), 'old css')
})

// A retention record can delay a drop, never cause one (re-review, 2026-10-25).
for (const [label, write] of [
  ['an unknown version', (id, at) => ({ version: 2, superseded: { [id]: at } })],
  ['a map that is an array', () => ({ version: 1, superseded: [] })],
  ['a time that is not a number', id => ({ version: 1, superseded: { [id]: 'yesterday' } })],
  ['a time before the tree was built', id => ({ version: 1, superseded: { [id]: T0 - DAY } })],
  ['a time in the future', id => ({ version: 1, superseded: { [id]: Date.now() + DAY } })],
]) {
  test(`a retention record with ${label} drops nothing and restarts the clock`, async t => {
    const { publish, has, plant, output } = await carryFixture(t, 'record')
    await publish([['decks/deck.html', idAt(T0 + 1000)]])
    plant(idAt(T0))
    writeFileSync(join(output, '_assets-retention.json'), JSON.stringify(write(idAt(T0), Date.now() - 2 * DAY)))
    const before = Date.now()
    await publish([['decks/deck.html', idAt(T0 + 2000)]])
    assert.equal(has(idAt(T0)), true, 'an untrusted record must not expire a tree')
    const since = JSON.parse(readFileSync(join(output, '_assets-retention.json'), 'utf8')).superseded[idAt(T0)]
    assert.ok(since >= before && since <= Date.now(), 'its clock restarted at this publish')
  })
}

test('carrying everything for incomplete metadata clears the clocks it could not judge', async t => {
  const { publish, has, plant, age, output } = await carryFixture(t, 'reset')
  await publish([['decks/deck.html', idAt(T0 + 1000)]])
  plant(idAt(T0))
  age(idAt(T0))
  writeFileSync(join(output, 'page-info.json'), 'not json')
  await publish([['decks/deck.html', idAt(T0 + 2000)]])
  assert.deepEqual(JSON.parse(readFileSync(join(output, '_assets-retention.json'), 'utf8')).superseded, {},
    'no stale clock survives a publish that could not judge')
  await publish([['decks/deck.html', idAt(T0 + 3000)]])
  assert.equal(has(idAt(T0)), true, 'so the next publish starts its clock again instead of expiring it')
})

test('a tree a staged page names is never dropped, even when only the live output holds it', async t => {
  const { publish, has, plant, age } = await carryFixture(t, 'named')
  await publish([['one.html', idAt(T0 + 1000)]])
  plant(idAt(T0))
  age(idAt(T0))
  // The staged page-info names idAt(T0) for two.html, but the staged output
  // has no directory for it: only the live output does.
  const pages = [['one.html', idAt(T0 + 2000)], ['two.html', idAt(T0)]]
  await publish(pages, { omit: [idAt(T0)] })
  assert.equal(has(idAt(T0)), true, 'a page of the new output loads from it')
})

// Held trees move into the new output instead of being copied (2026-10-26).
// Cloning each one cost 4.3 s at Skip's deck's 309 trees; the move is one
// rename whatever is held, so it must also come back on a rollback and on
// recovery from a crash at any point of the swap.
async function heldFixture(t, label, held) {
  const fixture = await carryFixture(t, label)
  await fixture.publish([['decks/deck.html', idAt(T0)]])
  // Superseded under a day ago, so every one is carried.
  const trees = Array.from({ length: held }, (_, i) => idAt(T0 + 1000 + i))
  for (const id of trees) fixture.plant(id)
  return { ...fixture, trees, next: idAt(T0 + 1000 + held + 1) }
}

test('held trees are carried by moving them, in time that does not grow with how many are held', async t => {
  const timed = async (label, held) => {
    const { publish, has, trees, next, output } = await heldFixture(t, label, held)
    const started = performance.now()
    await publish([['decks/deck.html', next]])
    const ms = performance.now() - started
    assert.ok(trees.every(has), `all ${held} held trees are still served`)
    assert.equal(has(next), true)
    assert.equal(existsSync(join(output, '_assets', idAt(T0), 'tippy.css')), true, 'the previous build is still carried')
    return ms
  }
  const few = await timed('held10', 10)
  const many = await timed('held300', 300)
  assert.ok(many < few + 500, `300 held trees took ${Math.round(many)} ms against ${Math.round(few)} ms for 10`)
})

test('a publish that fails after the move puts every held tree back into the live output', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-move-rollback-'))
  const instances = mkdtempSync(join(tmpdir(), 'tlda-publish-move-rollback-inst-'))
  t.after(async () => {
    await closeProjectStore()
    for (const dir of [root, instances]) rmSync(dir, { recursive: true, force: true })
  })
  const name = 'deck'
  await initProjectStore(root)
  createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const first = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'one' }], message: 'one' })
  await git.advanceHead(name, first, null)
  assert.equal((await publishBuildInstance(name, first, null, servedInstance(instances, 'one', [['decks/deck.html', idAt(T0)]]), [])).published, true)
  const output = join(root, name, 'output')
  const held = [idAt(T0 + 1000), idAt(T0 + 2000)]
  for (const id of held) { mkdirSync(join(output, '_assets', id), { recursive: true }); writeFileSync(join(output, '_assets', id, 'tippy.css'), `${id} css`) }
  const second = await git.acceptRevision({ project: name, parent: first, files: [{ path: 'main.md', content: 'two' }], message: 'two' })
  // `.quarto/xref` swaps after `output`, and cannot land under a `.quarto`
  // that is a file: the swap fails with the new output already renamed live.
  writeFileSync(join(root, name, '.quarto'), 'not a directory')
  const failing = servedInstance(instances, 'two', [['decks/deck.html', idAt(T0 + 3000)]])
  mkdirSync(join(failing, '.quarto', 'xref'), { recursive: true })
  await assert.rejects(publishBuildInstance(name, second, null, failing, []), /EEXIST|ENOTDIR/)
  rmSync(join(root, name, '.quarto'))
  for (const id of [idAt(T0), ...held]) assert.equal(readFileSync(join(output, '_assets', id, 'tippy.css'), 'utf8'), `${id} css`, `${id} is back`)
  assert.equal(existsSync(join(output, '_assets', idAt(T0 + 3000))), false, 'the failed build\'s own tree is not left behind')
  assert.equal(readFileSync(join(output, 'artifact.txt'), 'utf8'), 'one artifact', 'the previous output is restored')
  assert.deepEqual(readdirSync(join(root, name)).filter(entry => entry.startsWith('.build-publish-')), [])
})

// A rollback that cannot finish must never delete the transaction holding the
// previous output: it keeps it, raises the sync-error badge, and recovery at
// the next start restores from it.
async function failingAfterMove(t, label) {
  const root = mkdtempSync(join(tmpdir(), `tlda-publish-${label}-`))
  const instances = mkdtempSync(join(tmpdir(), `tlda-publish-${label}-inst-`))
  t.after(async () => {
    const { setPublicationRollbackFaultForTest } = await import('./build-dispatch.mjs')
    setPublicationRollbackFaultForTest(null)
    closeAllRooms()
    await closeProjectStore()
    for (const dir of [root, instances]) {
      for (const entry of existsSync(join(dir, 'deck')) ? readdirSync(join(dir, 'deck')) : []) chmodSync(join(dir, 'deck', entry), 0o755)
      rmSync(dir, { recursive: true, force: true })
    }
  })
  const name = 'deck'
  // The critical badge is the sentinel's sync error, so the room is real.
  initSyncRooms(root, { evictIdleRooms: false })
  await writeSentinel(`doc-${name}`, { commitHash: 'one', acceptSeq: 1 })
  await initProjectStore(root)
  createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const first = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'one' }], message: 'one' })
  await git.advanceHead(name, first, null)
  assert.equal((await publishBuildInstance(name, first, null, servedInstance(instances, 'one', [['decks/deck.html', idAt(T0)]]), [])).published, true)
  const project = join(root, name)
  const output = join(project, 'output')
  const held = [idAt(T0), idAt(T0 + 1000), idAt(T0 + 2000)]
  for (const id of held.slice(1)) { mkdirSync(join(output, '_assets', id), { recursive: true }); writeFileSync(join(output, '_assets', id, 'tippy.css'), `${id} css`) }
  const second = await git.acceptRevision({ project: name, parent: first, files: [{ path: 'main.md', content: 'two' }], message: 'two' })
  writeFileSync(join(project, '.quarto'), 'not a directory')
  const failing = servedInstance(instances, 'two', [['decks/deck.html', idAt(T0 + 3000)]])
  mkdirSync(join(failing, '.quarto', 'xref'), { recursive: true })
  const publish = () => publishBuildInstance(name, second, null, failing, [])
  const transactions = () => readdirSync(project).filter(entry => entry.startsWith('.build-publish-'))
  const restored = label => {
    for (const id of held) assert.equal(readFileSync(join(output, '_assets', id, 'tippy.css'), 'utf8'), `${id} css`, `${label}: ${id} is served`)
    assert.equal(readFileSync(join(output, 'artifact.txt'), 'utf8'), 'one artifact', `${label}: the previous output is served`)
  }
  return { project, output, held, publish, transactions, restored, clear: () => rmSync(join(project, '.quarto')) }
}

test('a damaged marker still returns every held tree on rollback', async t => {
  const { setPublicationRollbackFaultForTest } = await import('./build-dispatch.mjs')
  const { publish, transactions, restored, clear } = await failingAfterMove(t, 'damaged-marker')
  for (const damage of ['{"version":1,"movedIn":["', 'null']) {
    setPublicationRollbackFaultForTest(transaction => writeFileSync(join(transaction, 'assets-moved.json'), damage))
    await assert.rejects(publish(), /EEXIST|ENOTDIR/)
    restored(`marker ${damage}`)
    assert.deepEqual(transactions(), [], 'a rollback that finished removes its transaction')
  }
  setPublicationRollbackFaultForTest(null)
  clear()
})

test('a rollback that fails keeps the transaction with the previous output, and recovery restores it', async t => {
  const { keptPublicationTransactions, recoverBuildPublications, setPublicationRollbackFaultForTest } = await import('./build-dispatch.mjs')
  const { project, held, publish, transactions, restored, clear } = await failingAfterMove(t, 'failed-rollback')
  setPublicationRollbackFaultForTest(() => { throw new Error('injected rollback failure') })
  const errors = []
  const error = console.error
  console.error = (...args) => errors.push(args.join(' '))
  try {
    await assert.rejects(publish(), /EEXIST|ENOTDIR/, 'the publish error is still the one reported')
  } finally {
    console.error = error
    setPublicationRollbackFaultForTest(null)
  }
  const [kept] = transactions()
  assert.ok(kept, 'the transaction is kept')
  assert.match(errors.join('\n'), /CRITICAL publication transaction .* could not be restored \(injected rollback failure\)/)
  // The kept directory is what sync health reports, read from disk.
  assert.deepEqual(keptPublicationTransactions('deck'), [kept], 'sync health reports the kept transaction')
  // The previous output is on disk, its held trees moved into the new one.
  assert.equal(readFileSync(join(project, kept, 'old-output', 'artifact.txt'), 'utf8'), 'one artifact')
  for (const id of held) assert.ok(existsSync(join(project, 'output', '_assets', id, 'tippy.css')), `${id} is on disk`)
  clear()
  await recoverBuildPublications()
  restored('after recovery')
  assert.deepEqual(transactions(), [])
  assert.deepEqual(keptPublicationTransactions('deck'), [], 'and stops reporting it once recovery restores it')
})

test('a staging failure removes its unpublished copies and preserves the live document', async t => {
  const { keptPublicationTransactions } = await import('./build-dispatch.mjs')
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-staging-failure-'))
  const stagedRoot = mkdtempSync(join(tmpdir(), 'tlda-publish-staging-input-'))
  t.after(async () => {
    await closeProjectStore()
    chmodSync(join(stagedRoot, 'deck', 'build.log'), 0o644)
    rmSync(root, { recursive: true, force: true })
    rmSync(stagedRoot, { recursive: true, force: true })
  })
  await initProjectStore(root)
  createProject({ name: 'deck', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  const git = await (await sourceLifecycleStore('deck')).gitRepository()
  const head = await git.acceptRevision({ project: 'deck', files: [{ path: 'main.md', content: 'old' }], message: 'old' })
  await git.advanceHead('deck', head, null)
  const next = await git.acceptRevision({ project: 'deck', parent: head, files: [{ path: 'main.md', content: 'new' }], message: 'new' })
  const live = instance(root, 'deck', 'live')
  const staged = instance(stagedRoot, 'deck', 'unpublished')
  chmodSync(join(staged, 'build.log'), 0)

  const observedStaging = []
  const observe = setInterval(() => {
    if (readdirSync(live).some(entry => entry.startsWith('.build-publish-'))) {
      observedStaging.push(keptPublicationTransactions('deck'))
    }
  }, 10)
  try {
    await assert.rejects(publishBuildInstance('deck', next, 2, staged), /EACCES|permission denied/i)
  } finally {
    clearInterval(observe)
  }
  assert.ok(observedStaging.length > 0, 'the health check observed actual staging')
  assert.ok(observedStaging.every(kept => kept.length === 0), 'active staging and cleanup never report a failed rollback')
  assert.equal(await git.head('deck'), head)
  assert.equal(readFileSync(join(live, 'source', 'main.md'), 'utf8'), 'live source')
  assert.equal(readFileSync(join(live, 'output', 'artifact.txt'), 'utf8'), 'live')
  assert.deepEqual(keptPublicationTransactions('deck'), [], 'failed staging leaves no false rollback warning')
})

test('recovery removes interrupted staging but preserves unmarked previous output', async t => {
  const { keptPublicationTransactions, recoverBuildPublications } = await import('./build-dispatch.mjs')
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-staging-crash-'))
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  await initProjectStore(root)
  createProject({ name: 'deck', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  const live = instance(root, 'deck', 'live')
  const abandoned = join(live, '.build-publish-before-marker')
  mkdirSync(join(abandoned, 'new-source'), { recursive: true })
  mkdirSync(join(abandoned, 'new-output'), { recursive: true })
  writeFileSync(join(abandoned, 'new-source', 'main.md'), 'unpublished source')
  writeFileSync(join(abandoned, 'new-output', 'artifact.txt'), 'unpublished output')
  writeFileSync(join(abandoned, 'new-build.log'), 'unpublished log')
  const empty = join(live, '.build-publish-empty')
  mkdirSync(empty)
  const damaged = join(live, '.build-publish-lost-marker')
  mkdirSync(join(damaged, 'old-output'), { recursive: true })
  writeFileSync(join(damaged, 'old-output', 'artifact.txt'), 'held previous output')

  await recoverBuildPublications()
  assert.equal(existsSync(abandoned), false, 'only unpublished staging was left, so recovery removes it')
  assert.equal(existsSync(empty), false)
  assert.equal(readFileSync(join(live, 'source', 'main.md'), 'utf8'), 'live source')
  assert.equal(readFileSync(join(live, 'output', 'artifact.txt'), 'utf8'), 'live')
  assert.equal(readFileSync(join(damaged, 'old-output', 'artifact.txt'), 'utf8'), 'held previous output')
  assert.deepEqual(keptPublicationTransactions('deck'), ['.build-publish-lost-marker'])
})

test('a recovery that fails keeps the transaction and says so', async t => {
  const { recoverBuildPublications, setPublicationRollbackFaultForTest } = await import('./build-dispatch.mjs')
  const { project, output, held, publish, transactions, clear } = await failingAfterMove(t, 'failed-recovery')
  setPublicationRollbackFaultForTest(() => { throw new Error('injected rollback failure') })
  const quiet = console.error
  console.error = () => {}
  try { await assert.rejects(publish()) } finally { console.error = quiet; setPublicationRollbackFaultForTest(null) }
  clear()
  const [kept] = transactions()
  // `_assets` cannot go back into an old output that refuses writes.
  chmodSync(join(project, kept, 'old-output'), 0o555)
  const errors = []
  console.error = (...args) => errors.push(args.join(' '))
  try { await recoverBuildPublications() } finally { console.error = quiet }
  chmodSync(join(project, kept, 'old-output'), 0o755)
  assert.deepEqual(transactions(), [kept], 'the transaction is kept')
  assert.match(errors.join('\n'), /CRITICAL publication transaction .* could not be restored/)
  assert.equal(readFileSync(join(project, kept, 'old-output', 'artifact.txt'), 'utf8'), 'one artifact', 'the previous output is still on disk')
  for (const id of held) assert.ok(existsSync(join(output, '_assets', id, 'tippy.css')), `${id} is still on disk`)
  // A publication marker that cannot be read is kept as well.
  writeFileSync(join(project, kept, 'publication.json'), '{ truncated')
  console.error = () => {}
  try { await recoverBuildPublications() } finally { console.error = quiet }
  assert.deepEqual(transactions(), [kept], 'an unreadable publication marker is kept too')
})

// A crash leaves the transaction directory; recovery runs at the next start.
// Each case lays out what the swap leaves at one point, as the swap names it.
test('recovery after a crash at any point of the move restores the old output with every held tree', async t => {
  const { recoverBuildPublications } = await import('./build-dispatch.mjs')
  const root = mkdtempSync(join(tmpdir(), 'tlda-publish-move-recover-'))
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  const name = 'deck'
  await initProjectStore(root)
  createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const head = await git.acceptRevision({ project: name, files: [{ path: 'main.md', content: 'one' }], message: 'one' })
  await git.advanceHead(name, head, null)
  const unpublished = await git.acceptRevision({ project: name, parent: head, files: [{ path: 'main.md', content: 'two' }], message: 'two' })
  const project = join(root, name)
  const held = ['held-a', 'held-b']
  const tree = (dir, ids, text) => { for (const id of ids) { mkdirSync(join(dir, id), { recursive: true }); writeFileSync(join(dir, id, 'tippy.css'), `${id} ${text}`) } }
  const transaction = () => {
    const dir = join(project, '.build-publish-crash')
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'publication.json'), JSON.stringify({ version: 1, project: name, expectedHead: head, sourceRevision: unpublished }))
    writeFileSync(join(dir, 'assets-moved.json'), JSON.stringify({ version: 1, movedIn: ['new-build'] }))
    return dir
  }
  const oldOutput = dir => { mkdirSync(join(dir, 'old-output'), { recursive: true }); writeFileSync(join(dir, 'old-output', 'artifact.txt'), 'old'); return join(dir, 'old-output') }
  const newOutput = dir => { mkdirSync(join(dir, 'new-output'), { recursive: true }); writeFileSync(join(dir, 'new-output', 'artifact.txt'), 'new'); return join(dir, 'new-output') }
  const check = async label => {
    await recoverBuildPublications()
    const output = join(project, 'output')
    assert.equal(readFileSync(join(output, 'artifact.txt'), 'utf8'), 'old', `${label}: the old output is restored`)
    for (const id of held) assert.equal(readFileSync(join(output, '_assets', id, 'tippy.css'), 'utf8'), `${id} live`, `${label}: ${id} is back`)
    assert.equal(existsSync(join(output, '_assets', 'new-build')), false, `${label}: the unpublished build's tree is not left behind`)
    assert.equal(existsSync(join(project, '.build-publish-crash')), false, `${label}: the transaction is cleaned up`)
    rmSync(output, { recursive: true, force: true })
  }

  // Mid-move: the new tree already joined the old _assets, still in the old output.
  let dir = transaction()
  tree(join(oldOutput(dir), '_assets'), [...held], 'live')
  tree(join(dir, 'old-output', '_assets'), ['new-build'], 'new')
  newOutput(dir)
  await check('mid-move')

  // Moved into the staged output, not yet renamed live.
  dir = transaction()
  oldOutput(dir)
  tree(join(newOutput(dir), '_assets'), [...held], 'live')
  tree(join(dir, 'new-output', '_assets'), ['new-build'], 'new')
  await check('in the staged output')

  // Renamed live, head not yet advanced.
  dir = transaction()
  oldOutput(dir)
  mkdirSync(join(project, 'output'), { recursive: true })
  writeFileSync(join(project, 'output', 'artifact.txt'), 'new')
  tree(join(project, 'output', '_assets'), [...held], 'live')
  tree(join(project, 'output', '_assets'), ['new-build'], 'new')
  await check('swapped, head not advanced')

  // After the head advanced: the new output stands, with every tree.
  dir = transaction()
  writeFileSync(join(dir, 'publication.json'), JSON.stringify({ version: 1, project: name, expectedHead: head, sourceRevision: head }))
  oldOutput(dir)
  mkdirSync(join(project, 'output'), { recursive: true })
  writeFileSync(join(project, 'output', 'artifact.txt'), 'new')
  tree(join(project, 'output', '_assets'), [...held], 'live')
  tree(join(project, 'output', '_assets'), ['new-build'], 'new')
  await recoverBuildPublications()
  assert.equal(readFileSync(join(project, 'output', 'artifact.txt'), 'utf8'), 'new')
  for (const id of [...held, 'new-build']) assert.equal(existsSync(join(project, 'output', '_assets', id, 'tippy.css')), true, `after the head: ${id} stays`)
  assert.equal(existsSync(dir), false)
})
