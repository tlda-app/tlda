import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { clearStaleChunkCaches, materializeBuildInstance } from './build-instance.mjs'
import { closeProjectStore, createProject, initProjectStore, setProjectPathOverride, sourceDir, sourceLifecycleStore } from './project-store.mjs'
import { commitSnapshot, shadowRepoDir } from './shadow-repo.mjs'

test('concurrent same-project instances read immutable revisions and cannot share private writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-instance-test-'))
  const instances = []
  try {
    await initProjectStore(root)
    createProject({ name: 'paper', mainFile: 'main.md', format: 'markdown' })
    const lifecycle = await sourceLifecycleStore('paper', { context: { referencedRoots: ['main.md'] } })
    const old = await lifecycle.bootstrap({
      expectedRevision: null,
      sourceManifest: ['main.md'],
      files: [{ path: 'main.md', content: 'old revision' }],
    })
    const newer = await lifecycle.submit({
      expectedRevision: old.authority.currentRevision,
      sourceManifest: ['main.md'],
      files: [{ path: 'main.md', content: 'new revision' }],
    })
    writeFileSync(join(sourceDir('paper'), 'main.md'), 'mutable working copy')

    instances.push(...await Promise.all([
      materializeBuildInstance({ name: 'paper', sourceRevision: old.authority.currentRevision, buildTree: old.authority.currentRevision, lifecycle }),
      materializeBuildInstance({ name: 'paper', sourceRevision: newer.authority.currentRevision, buildTree: newer.authority.currentRevision, lifecycle }),
    ]))
    assert.notEqual(instances[0].project, instances[1].project)
    assert.equal(readFileSync(join(instances[0].source, 'main.md'), 'utf8'), 'old revision')
    assert.equal(readFileSync(join(instances[1].source, 'main.md'), 'utf8'), 'new revision')

    writeFileSync(join(instances[0].output, 'private.txt'), 'old output')
    assert.throws(() => readFileSync(join(instances[1].output, 'private.txt')), /ENOENT/)
    assert.equal(readFileSync(join(sourceDir('paper'), 'main.md'), 'utf8'), 'mutable working copy')
  } finally {
    await closeProjectStore()
    for (const instance of instances) rmSync(instance.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test('materializes tracked symbolic links as admitted regular files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-instance-symlink-test-'))
  let instance
  try {
    const lifecycle = {
      async readRevision() {
        return { id: 'revision', files: [
          { path: '_quarto.yml', mode: '120000' },
          { path: '_quarto_book.yml', mode: '100644' },
        ] }
      },
      // The real store reads many blobs per call and returns a Map; these
      // stand-ins follow it. Only the fixtures changed -- the assertions are
      // the ones written against the per-file implementation.
      async readRevisionFiles(_revision, paths) {
        return new Map(paths.map(path => [
          path,
          Buffer.from(path === '_quarto.yml' ? '_quarto_book.yml' : 'project:\n  type: book\n'),
        ]))
      },
    }
    instance = await materializeBuildInstance({
      name: 'course',
      sourceRevision: 'revision',
      buildTree: 'revision',
      lifecycle,
      temporaryRoot: root,
      materializeLinks: true,
    })
    const link = join(instance.source, '_quarto.yml')
    assert.equal(lstatSync(link).isSymbolicLink(), false)
    assert.equal(readFileSync(link, 'utf8'), 'project:\n  type: book\n')
  } finally {
    if (instance) rmSync(instance.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test('can seed prior rendered output without mixing it into source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-instance-seed-output-test-'))
  const live = join(root, 'live')
  let instance
  try {
    mkdirSync(join(live, 'output'), { recursive: true })
    writeFileSync(join(live, 'output', 'chapter.html'), 'prior render')
    const lifecycle = {
      async readRevision() { return { files: [{ path: 'chapter.qmd', mode: '100644' }] } },
      async readRevisionFiles(_revision, paths) { return new Map(paths.map(p => [p, Buffer.from('# changed chapter')])) },
    }
    instance = await materializeBuildInstance({
      name: 'course', sourceRevision: 'revision', buildTree: 'revision', lifecycle,
      seedProject: live, seedOutput: true, temporaryRoot: root,
    })
    assert.equal(readFileSync(join(instance.output, 'chapter.html'), 'utf8'), 'prior render')
    assert.equal(readFileSync(join(instance.source, 'chapter.qmd'), 'utf8'), '# changed chapter')
  } finally {
    if (instance) rmSync(instance.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test('version snapshots keep a build instance relative symlink relative', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-shadow-relative-link-test-'))
  let instance
  const name = 'course'
  try {
    await initProjectStore(root)
    createProject({ name, mainFile: 'index.qmd', format: 'qmd' })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const revision = await git.acceptRevision({
      project: name,
      files: [
        { path: 'index.qmd', content: 'placeholder' },
        { path: 'lectures/lecture.qmd', content: '# Lecture' },
      ],
      message: 'relative-link snapshot',
    })
    instance = await materializeBuildInstance({ name, sourceRevision: revision, buildTree: revision, lifecycle, temporaryRoot: root })
    unlinkSync(join(instance.source, 'index.qmd'))
    mkdirSync(join(instance.source, 'lectures'), { recursive: true })
    symlinkSync('lectures/lecture.qmd', join(instance.source, 'index.qmd'))
    setProjectPathOverride(name, instance.project)

    const result = await commitSnapshot(name, revision)

    assert.equal(result.status, 'committed')
    assert.equal(readlinkSync(join(shadowRepoDir(name), 'index.qmd')), 'lectures/lecture.qmd')
  } finally {
    setProjectPathOverride(name, null)
    await closeProjectStore()
    if (instance) rmSync(instance.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test('version snapshots copy a scoped directory recursively', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-shadow-directory-test-'))
  let instance
  const name = 'course-directory'
  try {
    await initProjectStore(root)
    createProject({ name, mainFile: 'index.qmd', format: 'qmd' })
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const revision = await git.acceptRevision({
      project: name,
      files: [
        { path: 'index.qmd', content: 'placeholder' },
        { path: 'assets', content: 'materialized link placeholder' },
      ],
      message: 'directory snapshot',
    })
    instance = await materializeBuildInstance({ name, sourceRevision: revision, buildTree: revision, lifecycle, temporaryRoot: root })
    unlinkSync(join(instance.source, 'assets'))
    mkdirSync(join(instance.source, 'assets'), { recursive: true })
    writeFileSync(join(instance.source, 'assets', 'figure.txt'), 'figure')
    setProjectPathOverride(name, instance.project)

    const result = await commitSnapshot(name, revision)

    assert.equal(result.status, 'committed')
    assert.equal(readFileSync(join(shadowRepoDir(name), 'assets', 'figure.txt'), 'utf8'), 'figure')
  } finally {
    setProjectPathOverride(name, null)
    await closeProjectStore()
    if (instance) rmSync(instance.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

const STALE_DOC = `---
title: t
---

Prose here.

{{< include helper.qmd >}}

\`\`\`{r}
#| label: setup
S = 1000
\`\`\`

\`\`\`{r}
#| label: caller
print(S)
\`\`\`
`

function staleFixture(newDoc) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-stale-cache-test-'))
  mkdirSync(join(root, 'doc_cache'), { recursive: true })
  writeFileSync(join(root, 'doc_cache', 'cache.rds'), 'cached chunks')
  writeFileSync(join(root, 'doc.qmd'), newDoc)
  writeFileSync(join(root, 'helper.qmd'), 'Helper prose.\n')
  return root
}

// A prose-only edit to the document keeps its chunk cache: the regions that
// execute did not move, so knitr's own keys would hit and deleting the cache
// first only forces a full R re-execution.
test('a prose-only document change keeps its knitr chunk cache', () => {
  const root = staleFixture(STALE_DOC.replace('Prose here.', 'Prose here. More.'))
  try {
    const result = clearStaleChunkCaches(root, ['doc.qmd'], new Map([['doc.qmd', STALE_DOC]]))
    assert.deepEqual(result.cleared, [])
    assert.deepEqual(result.kept, [{ document: 'doc.qmd' }])
    assert.equal(readFileSync(join(root, 'doc_cache', 'cache.rds'), 'utf8'), 'cached chunks')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The S=1000 case the document-granular rule was written for: a helper
// redefined in one chunk while the calling chunk's own text is untouched.
// Same-document code moved, so the cache clears.
test('a same-document helper redefinition clears despite an untouched caller', () => {
  const root = staleFixture(STALE_DOC.replace('S = 1000', 'S = 100000'))
  try {
    const result = clearStaleChunkCaches(root, ['doc.qmd'], new Map([['doc.qmd', STALE_DOC]]))
    assert.deepEqual(result.kept, [])
    assert.equal(result.cleared.length, 1)
    assert.equal(result.cleared[0].document, 'doc.qmd')
    assert.throws(() => readFileSync(join(root, 'doc_cache', 'cache.rds')), /ENOENT/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// An included helper changed: the document's own bytes are identical but its
// closure moved, so the cache clears exactly as before.
test('an included-helper change clears even with identical document bytes', () => {
  const root = staleFixture(STALE_DOC)
  writeFileSync(join(root, 'helper.qmd'), 'Helper prose, redefined.\n')
  try {
    const result = clearStaleChunkCaches(root, ['helper.qmd'], new Map([['doc.qmd', STALE_DOC]]))
    assert.deepEqual(result.kept, [])
    assert.equal(result.cleared.length, 1)
    assert.throws(() => readFileSync(join(root, 'doc_cache', 'cache.rds')), /ENOENT/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Without the previous revision's bytes nothing can be proven prose: a
// prose-only edit clears, which is the previous behavior.
test('a prose-only change clears when the old revision is unavailable', () => {
  const root = staleFixture(STALE_DOC.replace('Prose here.', 'Prose here. More.'))
  try {
    const result = clearStaleChunkCaches(root, ['doc.qmd'], null)
    assert.deepEqual(result.kept, [])
    assert.equal(result.cleared.length, 1)
    const root2 = staleFixture(STALE_DOC.replace('Prose here.', 'Prose here. More.'))
    try {
      const missing = clearStaleChunkCaches(root2, ['doc.qmd'], new Map([['doc.qmd', null]]))
      assert.deepEqual(missing.kept, [])
      assert.equal(missing.cleared.length, 1)
    } finally {
      rmSync(root2, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A data file the document's R code reads changed: the closure sees it, so
// the chunk cache clears. Before the execution-read base fix the CSV never
// joined the closure and the edit kept serving pre-edit calculations.
test('a data-file change clears the reading document\'s chunk cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-stale-data-test-'))
  mkdirSync(join(root, 'chapters', 'doc_cache'), { recursive: true })
  mkdirSync(join(root, 'data'), { recursive: true })
  writeFileSync(join(root, 'chapters', 'doc_cache', 'cache.rds'), 'cached chunks')
  writeFileSync(join(root, 'chapters', 'doc.qmd'), '---\ntitle: t\n---\n\n```{r}\ntown <- read.csv("data/town.csv")\n```\n')
  writeFileSync(join(root, 'data', 'town.csv'), 'h\n1\n')
  try {
    const result = clearStaleChunkCaches(root, ['data/town.csv'], new Map())
    assert.deepEqual(result.kept, [])
    assert.equal(result.cleared.length, 1)
    assert.equal(result.cleared[0].document, 'chapters/doc.qmd')
    assert.throws(() => readFileSync(join(root, 'chapters', 'doc_cache', 'cache.rds')), /ENOENT/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a change outside the closure leaves caches alone', () => {
  const root = staleFixture(STALE_DOC)
  try {
    const result = clearStaleChunkCaches(root, ['other.qmd'], new Map([['doc.qmd', STALE_DOC]]))
    assert.deepEqual(result.cleared, [])
    assert.deepEqual(result.kept, [])
    assert.equal(readFileSync(join(root, 'doc_cache', 'cache.rds'), 'utf8'), 'cached chunks')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// The wiring: materialize reads the previous built revision's document bytes
// and a prose-only change keeps the seeded chunk cache in the instance.
test('materialize keeps a seeded chunk cache across a prose-only change', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-instance-keep-test-'))
  const live = join(root, 'live')
  let instance
  try {
    mkdirSync(join(live, 'source', 'doc_cache'), { recursive: true })
    writeFileSync(join(live, 'source', 'doc_cache', 'cache.rds'), 'cached chunks')
    const newDoc = STALE_DOC.replace('Prose here.', 'Prose here. More.')
    const lifecycle = {
      async readRevision() { return { id: 'new', files: [
        { path: 'doc.qmd', mode: '100644' },
        { path: 'helper.qmd', mode: '100644' },
      ] } },
      async readRevisionFiles(revision, paths) {
        return new Map(paths.map(path => {
          const content = path === 'doc.qmd'
            ? (revision === 'old' ? STALE_DOC : newDoc)
            : 'Helper prose.\n'
          return [path, Buffer.from(content)]
        }))
      },
    }
    instance = await materializeBuildInstance({
      name: 'course', sourceRevision: 'new', buildTree: 'new', lifecycle,
      seedProject: live, temporaryRoot: root,
      changedFiles: ['doc.qmd'], priorRevision: 'old',
    })
    assert.equal(readFileSync(join(instance.source, 'doc_cache', 'cache.rds'), 'utf8'), 'cached chunks')
    assert.deepEqual(instance.timings.keptChunkCaches, [{ document: 'doc.qmd' }])
    assert.deepEqual(instance.timings.staleChunkCaches, [])
  } finally {
    if (instance) rmSync(instance.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

// A previous revision the store cannot serve degrades to clearing, never to
// failing the render: the output is today's correct output, just slower.
test('materialize clears chunk caches when the previous revision is unreadable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-instance-clear-fallback-test-'))
  const live = join(root, 'live')
  let instance
  try {
    mkdirSync(join(live, 'source', 'doc_cache'), { recursive: true })
    writeFileSync(join(live, 'source', 'doc_cache', 'cache.rds'), 'cached chunks')
    const newDoc = STALE_DOC.replace('Prose here.', 'Prose here. More.')
    const lifecycle = {
      async readRevision() { return { id: 'new', files: [
        { path: 'doc.qmd', mode: '100644' },
        { path: 'helper.qmd', mode: '100644' },
      ] } },
      async readRevisionFiles(revision, paths) {
        if (revision === 'old') throw new Error('revision store unavailable')
        return new Map(paths.map(path => [path, Buffer.from(path === 'doc.qmd' ? newDoc : 'Helper prose.\n')]))
      },
    }
    instance = await materializeBuildInstance({
      name: 'course', sourceRevision: 'new', buildTree: 'new', lifecycle,
      seedProject: live, temporaryRoot: root,
      changedFiles: ['doc.qmd'], priorRevision: 'old',
    })
    assert.throws(() => readFileSync(join(instance.source, 'doc_cache', 'cache.rds')), /ENOENT/)
    assert.deepEqual(instance.timings.keptChunkCaches, [])
    assert.equal(instance.timings.staleChunkCaches.length, 1)
  } finally {
    if (instance) rmSync(instance.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})
