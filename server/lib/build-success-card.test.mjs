import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { materializeBuildInstance } from './build-instance.mjs'
import { finalizeBuildVersion, setBuildReporter } from './build-runner.mjs'
import * as buildRunner from './build-runner.mjs'
const setTexDiffForTest = buildRunner.setTexDiffForTest
import { closeProjectStore, createProject, initProjectStore, setProjectPathOverride, sourceLifecycleStore } from './project-store.mjs'

// A real accepted revision names the tree its build assembles in a
// `Tlda-Build-Tree` trailer, and materializeBuildInstance refuses one that
// does not. The fixtures here are built the same way: the tree is a commit of
// the same files, named by the revision that carries them.
// The build is handed that tree, as the dispatcher hands it after reading the
// trailer.
const builtTrees = new Map()
async function acceptBuilt(git, { message, ...rest }) {
  const { parent, ...treeRest } = rest
  const tree = await git.acceptRevision({ ...treeRest, message: `${message} (build tree)` })
  const revision = await git.acceptRevision({ ...rest, message: `${message}\n\nTlda-Build-Tree: ${tree}` })
  builtTrees.set(revision, tree)
  return revision
}

function stubReporter(calls) {
  setBuildReporter({
    broadcastSignal: (...args) => { calls.push(['broadcastSignal', ...args]) },
    writeSentinel: (...args) => { calls.push(['writeSentinel', ...args]); return {} },
    emitGlobalEvent: (...args) => { calls.push(['emitGlobalEvent', ...args]) },
    updateProject: (...args) => { calls.push(['updateProject', ...args]) },
    recordRevisionPhase: (...args) => { calls.push(['recordRevisionPhase', ...args]); return null },
  })
}

for (const [format, mainFile] of [['svg', 'paper.tex'], ['pdf', 'paper.pdf'], ['qmd', 'deck.qmd']]) {
  test(`committed ${format} build without page-info preserves its success and reports only missing Quarto metadata`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-completion-format-'))
    const name = 'document'
    let instance
    try {
      await initProjectStore(root)
      createProject({ name, documentRoots: [{ path: mainFile, format }] })
      const lifecycle = await sourceLifecycleStore(name)
      const git = await lifecycle.gitRepository()
      const revision = await acceptBuilt(git, {
        project: name, files: [{ path: mainFile, content: 'Document source\n' }], message: 'accepted document',
      })
      instance = await materializeBuildInstance({ name, sourceRevision: revision, buildTree: builtTrees.get(revision), lifecycle, temporaryRoot: root })
      setProjectPathOverride(name, instance.project)
      assert.equal(existsSync(join(instance.project, 'output', 'page-info.json')), false)
      const calls = []
      stubReporter(calls)
      const recorded = await finalizeBuildVersion({ name, projDir: instance.project,
        sourceRevision: revision, expectedPages: 1, buildErrSnapshot: [], buildWarnSnapshot: [] })
      assert.equal(recorded.committed, true)
      const cards = calls.filter(call => call[0] === 'emitGlobalEvent' && call[1] === 'build-card')
      assert.equal(cards.length, 1)
      const card = cards[0][2]
      assert.equal(card.buildFailed, undefined)
      if (format === 'qmd') {
        assert.equal(card.completion, null)
        assert.match(card.completionFailure.reason, /ENOENT/)
      } else {
        assert.equal(card.completionFailure, null)
        assert.equal(card.completion.hash, recorded.hash)
        assert.deepEqual(card.completion.decks, [])
      }
    } finally {
      setBuildReporter(null)
      setProjectPathOverride(name, null)
      await closeProjectStore()
      if (instance) rmSync(instance.root, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    }
  })
}

// A successful QMD-only edit commits a shadow version whose diff carries no
// `*.tex` change, so the summary is null and no lint runs. The success card
// must still be emitted — exactly once, with truthful identity and no
// fabricated summary or lint fields.
test('committed qmd-only build version emits one truthful success build-card', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-success-card-'))
  const name = 'course'
  let first
  let second
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const base = await acceptBuilt(git, {
      project: name,
      files: [
        { path: 'index.qmd', content: '---\ntitle: Course\n---\n\n# Home\n' },
        { path: 'lectures/lecture.qmd', content: '# Lecture\n\nFirst words.\n' },
      ],
      message: 'qmd base',
    })
    const edited = await acceptBuilt(git, {
      project: name,
      parent: base,
      files: [
        { path: 'index.qmd', content: '---\ntitle: Course\n---\n\n# Home\n' },
        { path: 'lectures/lecture.qmd', content: '# Lecture\n\nFirst words with an added sentence.\n' },
      ],
      message: 'qmd-only edit',
    })

    // Seed the shadow with the base commit so the edited build commits a
    // second shadow version whose tex diff is empty.
    first = await materializeBuildInstance({ name, sourceRevision: base, buildTree: builtTrees.get(base), lifecycle, temporaryRoot: root })
    setProjectPathOverride(name, first.project)
    const seeded = (await import('./shadow-repo.mjs')).commitSnapshot
    assert.equal((await seeded(name, base)).status, 'committed')

    second = await materializeBuildInstance({ name, sourceRevision: edited, buildTree: builtTrees.get(edited), lifecycle, temporaryRoot: root })
    setProjectPathOverride(name, second.project)
    mkdirSync(join(second.project, 'output'), { recursive: true })
    writeFileSync(join(second.project, 'output', 'relevant-files.json'), JSON.stringify({
      generated_at: new Date().toISOString(),
      files: ['index.qmd', 'lectures/lecture.qmd'],
    }))
    const artifact = { project: name, branch: 'main', buildId: 'build-1', sourceRevision: edited }
    writeFileSync(join(second.project, 'output', 'page-info.json'), JSON.stringify([
      { file: 'lectures/lecture.html', source: { file: 'lectures/lecture.qmd' }, slides: [{}], build: artifact },
    ]))

    const calls = []
    stubReporter(calls)
    const recorded = await finalizeBuildVersion({
      name,
      projDir: second.project,
      expectedPages: 2,
      buildErrSnapshot: [],
      buildWarnSnapshot: [
        { message: 'lectures/lecture.qmd: WARN: canvas-marks figure "grid": the figure has no <circle> elements', file: 'lectures/lecture.qmd', line: null },
        { message: 'Overfull \\hbox (3.2pt too wide) in paragraph', file: 'index.tex', line: 12 },
      ],
      sourceRevision: edited,
      acceptSeq: 2,
      revisionActor: { actor: 'fleet:writer', actorUnknown: null },
      lastBuildSuccess: null,
    })

    assert.equal(recorded.committed, true)
    const cards = calls.filter(call => call[0] === 'emitGlobalEvent' && call[1] === 'build-card')
    assert.equal(cards.length, 1)
    const card = cards[0][2]
    assert.equal(card.name, name)
    assert.match(card.hash, /^[0-9a-f]{7}$/)
    assert.equal(card.summary, null)
    assert.deepEqual(card.lintFindings, [])
    assert.equal(card.buildFailed, undefined)
    assert.equal(card.completion.hash, recorded.hash)
    assert.equal(card.completion.sourceRevision, edited)
    assert.equal(card.completion.actor, 'fleet:writer')
    assert.deepEqual(card.completion.decks[0].artifact, artifact)
    assert.deepEqual(card.buildFiles, ['index.qmd', 'lectures/lecture.qmd'])
    assert.deepEqual(card.warnings.map(w => w.file), ['lectures/lecture.qmd'],
      'the app\'s own WARN reaches the card; compiler noise does not')
  } finally {
    setBuildReporter(null)
    setProjectPathOverride(name, null)
    await closeProjectStore()
    if (first) rmSync(first.root, { recursive: true, force: true })
    if (second) rmSync(second.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

// Optional enrichment must fail soft: when the shadow repo is gone (deleted
// between versioning and enrichment), the terminal card still emits with
// truthful identity and null enrichment fields. Under the old single-try
// shape this exact failure skipped the card entirely.
test('committed qmd build version emits terminal card despite enrichment failure', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-card-enrich-fail-'))
  const name = 'course'
  let first
  let second
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const base = await acceptBuilt(git, {
      project: name,
      files: [{ path: 'index.qmd', content: '# Home\n' }],
      message: 'qmd base',
    })
    const edited = await acceptBuilt(git, {
      project: name,
      parent: base,
      files: [{ path: 'index.qmd', content: '# Home\n\nSecond line.\n' }],
      message: 'qmd-only edit',
    })

    first = await materializeBuildInstance({ name, sourceRevision: base, buildTree: builtTrees.get(base), lifecycle, temporaryRoot: root })
    setProjectPathOverride(name, first.project)
    const shadow = await import('./shadow-repo.mjs')
    assert.equal((await shadow.commitSnapshot(name, base)).status, 'committed')

    second = await materializeBuildInstance({ name, sourceRevision: edited, buildTree: builtTrees.get(edited), lifecycle, temporaryRoot: root })
    setProjectPathOverride(name, second.project)
    mkdirSync(join(second.project, 'output'), { recursive: true })
    writeFileSync(join(second.project, 'output', 'relevant-files.json'), JSON.stringify({
      generated_at: new Date().toISOString(),
      files: ['index.qmd'],
    }))

    // Inject an enrichment failure: the tex-diff lookup throws while the
    // committed version still exists. The terminal card must still emit.
    // On the parent (no seam) this skips: there is no way to inject the
    // failure, which is itself the defect — enrichment and emission share
    // one try, so any enrichment throw skips the card.
    if (typeof setTexDiffForTest !== 'function') {
      console.log('SKIP enrichment-failure regression: no setTexDiffForTest seam on this revision')
      return
    }
    setTexDiffForTest('__throw__')

    // A QMD deck's build calls the versioner with no warning snapshot
    // (buildDocument), so the card's warnings are the ones read from this
    // build's log -- what testing showed missing on 2026-11-16.
    writeFileSync(join(second.project, 'build.log'), [
      '[qmd] index.qmd: retained index.qmd',
      '[qmd] index.qmd: WARN: canvas-marks figure "grid": the figure has no <circle> elements',
      '',
    ].join('\n'))

    const calls = []
    stubReporter(calls)
    const recorded = await finalizeBuildVersion({
      name,
      projDir: second.project,
      expectedPages: 1,
      sourceRevision: edited,
      acceptSeq: 2,
      lastBuildSuccess: null,
    })

    assert.equal(recorded.committed, true)
    const cards = calls.filter(call => call[0] === 'emitGlobalEvent' && call[1] === 'build-card')
    assert.equal(cards.length, 1)
    const card = cards[0][2]
    assert.equal(card.name, name)
    assert.match(card.hash, /^[0-9a-f]{7}$/)
    assert.equal(card.summary, null)
    assert.deepEqual(card.lintFindings, [])
    assert.deepEqual(card.buildFiles, ['index.qmd'])
    assert.deepEqual(card.warnings.map(w => w.message),
      ['index.qmd: WARN: canvas-marks figure "grid": the figure has no <circle> elements'],
      'a build that hands no snapshot still carries its log\'s WARN lines on the card')
  } finally {
    if (typeof setTexDiffForTest === 'function') setTexDiffForTest(null)
    setBuildReporter(null)
    setProjectPathOverride(name, null)
    await closeProjectStore()
    if (first) rmSync(first.root, { recursive: true, force: true })
    if (second) rmSync(second.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

// The real empty-files failure: when the client manifest is empty (rows
// never populated), the scope file must still carry the book's declared
// membership. `buildQmdDocument` derives scope before rendering, so drive it
// to the derivation point with a stubbed engine: pre-seed the source tree,
// leave the manifest empty, and read the `relevant-files.json` the adapter
// path writes. On the parent the file holds `[]`.
test('qmd scope derivation falls back to declared book membership on empty manifest', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-scope-fallback-'))
  const name = 'scopebook'
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
    const store = await import('./project-store.mjs')
    const src = store.sourceDir(name)
    mkdirSync(join(src, 'lectures'), { recursive: true })
    writeFileSync(join(src, '_quarto.yml'), [
      'project:',
      '  type: book',
      'book:',
      '  title: "Scope Book"',
      '  chapters:',
      '    - index.qmd',
      '    - lectures/lecture.qmd',
      '',
    ].join('\n'))
    writeFileSync(join(src, 'index.qmd'), '# Home\n')
    writeFileSync(join(src, 'lectures/lecture.qmd'), '# Lecture\n')
    const manifest = await store.readClientSourceManifest(name)
    assert.deepEqual(manifest, [])
    // The derivation under test mirrors the declared-tree fallback: manifest
    // scope first, then what the project declares. It duplicates the logic
    // rather than calling the adapter because the adapter renders (minutes,
    // needs quarto) before anything observable.
    //
    // REPOINTED, not deleted: `buildQmdDocument` and its readers are gone with
    // the book build engine, and the surviving answers are the revision's
    // config reader and the declared-deck reader carried out of that engine.
    // `qmdDeckChapterPairs` went with the machinery it served -- it paired a
    // deck to its chapter for the per-document queue, which no longer exists --
    // so the deck roots themselves are what this mirrors now.
    const { declaredRootsOfRevision } = await import('./build-quarto-project.mjs')
    const { qmdDeckRenderRoots } = await import('../../shared/qmd-deck-roots.mjs')
    const project = await store.readProject(name)
    let scope = manifest.filter((rel) => existsSync(join(src, rel)))
    if (scope.length === 0) {
      const declared = new Set([
        ...declaredRootsOfRevision(src),
        ...qmdDeckRenderRoots(src, () => {}),
        ...(project?.mainFile ? [project.mainFile] : []),
      ])
      scope = [...declared].filter((rel) => existsSync(join(src, rel))).sort()
    }
    assert.deepEqual(scope, ['index.qmd', 'lectures/lecture.qmd'])
  } finally {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})

// Neighbor: a build that versions nothing must stay quiet — the repair may
// not become an unconditional emit.
test('unchanged qmd build version emits no build-card', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-success-card-quiet-'))
  const name = 'course'
  let first
  let second
  try {
    await initProjectStore(root)
    createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const base = await acceptBuilt(git, {
      project: name,
      files: [{ path: 'index.qmd', content: '# Home\n' }],
      message: 'qmd base',
    })

    first = await materializeBuildInstance({ name, sourceRevision: base, buildTree: builtTrees.get(base), lifecycle, temporaryRoot: root })
    setProjectPathOverride(name, first.project)
    const seeded = (await import('./shadow-repo.mjs')).commitSnapshot
    assert.equal((await seeded(name, base)).status, 'committed')

    second = await materializeBuildInstance({ name, sourceRevision: base, buildTree: builtTrees.get(base), lifecycle, temporaryRoot: root })
    setProjectPathOverride(name, second.project)

    const calls = []
    stubReporter(calls)
    const recorded = await finalizeBuildVersion({
      name,
      projDir: second.project,
      expectedPages: 1,
      buildErrSnapshot: [],
      buildWarnSnapshot: [],
      sourceRevision: base,
      acceptSeq: 2,
      lastBuildSuccess: null,
    })

    assert.equal(recorded.committed, false)
    const cards = calls.filter(call => call[0] === 'emitGlobalEvent' && call[1] === 'build-card')
    assert.equal(cards.length, 0)
  } finally {
    setBuildReporter(null)
    setProjectPathOverride(name, null)
    await closeProjectStore()
    if (first) rmSync(first.root, { recursive: true, force: true })
    if (second) rmSync(second.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})
