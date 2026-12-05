import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { materializeBuildInstance } from './build-instance.mjs'
import { closeProjectStore, createProject, initProjectStore, setProjectPathOverride, sourceDir, sourceLifecycleStore } from './project-store.mjs'
import { commitSnapshot, shadowRepoDir } from './shadow-repo.mjs'

test('concurrent same-project instances read immutable revisions and cannot share private writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-instance-test-'))
  const instances = []
  try {
    await initProjectStore(root)
    createProject({ name: 'paper', documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    const lifecycle = await sourceLifecycleStore('paper', { context: { referencedRoots: ['main.md'] } })
    const git = await lifecycle.gitRepository()
    const oldRev = await git.acceptRevision({
      project: 'paper',
      files: [{ path: 'main.md', content: 'old revision' }],
    })
    const newerRev = await git.acceptRevision({
      project: 'paper',
      parent: oldRev,
      files: [{ path: 'main.md', content: 'new revision' }],
    })
    writeFileSync(join(sourceDir('paper'), 'main.md'), 'mutable working copy')

    instances.push(...await Promise.all([
      materializeBuildInstance({ name: 'paper', sourceRevision: oldRev, buildTree: oldRev, lifecycle }),
      materializeBuildInstance({ name: 'paper', sourceRevision: newerRev, buildTree: newerRev, lifecycle }),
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

test('qmd instance assembly clones repeated private directory aliases', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-instance-directory-clone-'))
  try {
    const bytes = new Map([['a', Buffer.from('data')], ['b', Buffer.from('data')], ['data/x', Buffer.from('x')]])
    const lifecycle = {
      async readRevision() { return { id: 'revision', files: [...bytes.keys()].map(path => ({ path, mode: path === 'data/x' ? '100644' : '120000' })) } },
      async readRevisionFiles(_revision, paths) { return new Map(paths.map(path => [path, bytes.get(path)])) },
    }
    const instance = await materializeBuildInstance({ name: 'example', sourceRevision: 'revision', buildTree: 'revision', lifecycle, temporaryRoot: root, materializeLinks: true })
    assert.equal(instance.timings.clonedTrees, 1)
    assert.equal(instance.timings.sourceFiles, 3)
    assert.equal(instance.timings.sourceBytes, 3)
    writeFileSync(join(instance.source, 'b/x'), 'changed')
    assert.equal(readFileSync(join(instance.source, 'a/x'), 'utf8'), 'x')
    assert.equal(readFileSync(join(instance.source, 'data/x'), 'utf8'), 'x')
  } finally { rmSync(root, { recursive: true, force: true }) }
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
    createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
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
    createProject({ name, documentRoots: [{ path: 'index.qmd', format: 'qmd' }] })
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

// Carry opaque cache bytes; knitr owns validity for code, options and inputs.
// The old caller metadata makes this fail against the removed invalidator.
test('materialize carries chunk caches through source changes without reading an old revision', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-build-instance-cache-test-'))
  const live = join(root, 'live')
  let instance
  try {
    const files = new Map([
      ['doc.qmd', Buffer.from('---\ntitle: Changed\n---\n{{< include helper.qmd >}}\n')],
      ['helper.qmd', Buffer.from('\x60\x60\x60{r}\nS = 100000\n\x60\x60\x60\n')],
      ['data.csv', Buffer.from('value\n2\n')],
    ])
    mkdirSync(join(live, 'source', 'doc_cache'), { recursive: true })
    writeFileSync(join(live, 'source', 'doc_cache', 'cache.rds'), 'opaque knitr cache')
    const lifecycle = {
      async readRevision(revision) {
        assert.equal(revision, 'new')
        return { id: 'new', files: [...files.keys()].map(path => ({ path, mode: '100644' })) }
      },
      async readRevisionFiles(revision, paths) {
        assert.equal(revision, 'new', 'cache transport must not read the previous source revision')
        return new Map(paths.map(path => [path, files.get(path)]))
      },
    }
    instance = await materializeBuildInstance({
      name: 'course', sourceRevision: 'new', buildTree: 'new', lifecycle,
      seedProject: live, temporaryRoot: root,
      changedFiles: [...files.keys()], priorRevision: 'unavailable',
    })
    assert.equal(readFileSync(join(instance.source, 'doc_cache', 'cache.rds'), 'utf8'), 'opaque knitr cache')
    for (const [path, bytes] of files) assert.deepEqual(readFileSync(join(instance.source, path)), bytes)
    writeFileSync(join(instance.source, 'doc_cache', 'cache.rds'), 'private updated cache')
    assert.equal(readFileSync(join(live, 'source', 'doc_cache', 'cache.rds'), 'utf8'), 'opaque knitr cache')
  } finally {
    if (instance) rmSync(instance.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})
