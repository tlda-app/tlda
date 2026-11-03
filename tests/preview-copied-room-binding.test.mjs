import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync, symlinkSync, readlinkSync, readdirSync, chmodSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { copyPreviewProject } from '../cli/lib/dev-worktree.mjs'
import { createGitSyncManager } from '../daemon/git-sync-manager.mjs'
import { BuildQueueStore } from '../server/lib/build-queue-store.mjs'
import { artifactStoreDir, retainArtifact } from '../server/lib/build-artifacts.mjs'

test('copy bootstrap retains every build, selection and provenance across repeated copies', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-copy-artifacts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sourceProjects = join(root, 'seed', 'projects')
  const destinationProjects = join(root, 'preview', 'projects')
  const sourceDir = join(sourceProjects, 'example')
  const destinationDir = join(destinationProjects, 'example')
  const staged = join(root, 'staged')
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(staged)
  writeFileSync(join(sourceDir, 'deck.qmd'), 'retained source\n')
  writeFileSync(join(staged, 'payload.txt'), 'retained compiled bytes\n')
  const builds = []
  for (const [document, branch, buildId] of [['deck.qmd', 'main', 'first'], ['deck.qmd', 'main', 'second'], ['notes.qmd', 'review', 'third']]) {
    builds.push(await retainArtifact({ project: 'example', root: document, branch, buildId, fromDir: staged, sourceRevision: 'retained-source', storeRoot: sourceProjects }))
  }
  chmodSync(join(builds[0].dir, 'output', 'payload.txt'), 0o444)
  symlinkSync('payload.txt', join(builds[0].dir, 'output', 'linked.txt'))
  const extra = await retainArtifact({ project: 'example', root: 'local.qmd', branch: 'local', buildId: 'destination-only', fromDir: staged, sourceRevision: 'local-source', storeRoot: destinationProjects })
  const inventory = directory => Object.fromEntries(readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return Object.entries(inventory(path)).map(([name, value]) => [join(entry.name, name), value])
    return [[entry.name, entry.isSymbolicLink() ? { link: readlinkSync(path) } : { bytes: readFileSync(path), mode: statSync(path).mode & 0o777 }]]
  }))
  const sourceStore = artifactStoreDir('example', sourceProjects)
  const destinationStore = artifactStoreDir('example', destinationProjects)
  const before = inventory(sourceStore)
  const destinationOnly = inventory(extra.dir)

  for (let attempt = 0; attempt < 2; attempt++) {
    copyPreviewProject({ project: 'example', sourceDir, destinationDir, server: 'http://127.0.0.1:5195' })
    const copied = inventory(destinationStore)
    for (const [path, value] of Object.entries(before)) assert.deepEqual(copied[path], value, path)
    assert.deepEqual(inventory(extra.dir), destinationOnly)
    assert.deepEqual(inventory(sourceStore), before)
  }
})

test('copy bootstrap recopies read-only Git objects and retains destination-only history', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-copy-git-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sourceDir = join(root, 'seed')
  const destinationDir = join(root, 'preview', 'projects', 'example')
  const sourceGit = join(sourceDir, '.source-lifecycle', 'git')
  const destinationGit = join(destinationDir, '.source-lifecycle', 'git')
  mkdirSync(sourceGit, { recursive: true })
  execFileSync('git', ['init', '--bare', sourceGit], { stdio: 'pipe' })
  const git = (directory, args, input) => execFileSync('git', ['--git-dir', directory, ...args], { input, encoding: 'utf8' }).trim()
  const original = git(sourceGit, ['hash-object', '-w', '--stdin'], 'retained source history')
  const objectPath = directory => join(directory, 'objects', original.slice(0, 2), original.slice(2))
  assert.equal(statSync(objectPath(sourceGit)).mode & 0o777, 0o444)
  writeFileSync(join(sourceDir, 'deck.qmd'), 'before\n')
  symlinkSync('deck.qmd', join(sourceDir, 'linked.qmd'))
  symlinkSync('.source-lifecycle', join(sourceDir, 'history'))
  symlinkSync('unbuilt-generated.qmd', join(sourceDir, 'generated.qmd'))
  const copy = () => copyPreviewProject({ project: 'example', sourceDir, destinationDir, server: 'http://127.0.0.1:5195' })
  copy()
  const retained = git(destinationGit, ['hash-object', '-w', '--stdin'], 'destination-only history')
  writeFileSync(join(sourceDir, 'deck.qmd'), 'after\n')

  copy()

  assert.equal(git(destinationGit, ['cat-file', 'blob', original]), 'retained source history')
  assert.equal(git(destinationGit, ['cat-file', 'blob', retained]), 'destination-only history')
  assert.equal(git(sourceGit, ['cat-file', 'blob', original]), 'retained source history')
  assert.equal(statSync(objectPath(sourceGit)).mode & 0o777, 0o444)
  assert.equal(statSync(objectPath(destinationGit)).mode & 0o777, 0o444)
  assert.equal(readFileSync(join(destinationDir, 'deck.qmd'), 'utf8'), 'after\n')
  assert.equal(readlinkSync(join(destinationDir, 'linked.qmd')), 'deck.qmd')
  assert.equal(readlinkSync(join(destinationDir, 'history')), '.source-lifecycle')
  assert.equal(readlinkSync(join(destinationDir, 'generated.qmd')), 'unbuilt-generated.qmd')
})

test('a copied real-room binding accepts its new working directory and preserves its identity and bytes', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-room-binding-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sourceDir = join(root, 'seed')
  const destinationDir = join(root, 'preview', 'projects', 'example')
  const room = join(sourceDir, '.source-room')
  mkdirSync(join(room, 'working'), { recursive: true })
  mkdirSync(join(room, 'rooms'))
  const binding = { sourceDir: '/original/project/.source-room/working', bindingId: 'retained-binding', mainFile: 'deck.qmd', documentRoots: [] }
  const registry = JSON.stringify({ example: binding })
  writeFileSync(join(room, 'git-bindings.json'), registry)
  writeFileSync(join(room, 'rooms', 'deck.qmd.json'), 'retained room snapshot')
  writeFileSync(join(room, 'working', 'deck.qmd'), 'held source')
  writeFileSync(join(room, 'working', 'other.qmd'), 'unrelated draft')

  const workingDir = join(destinationDir, '.source-room', 'working')
  const server = 'http://127.0.0.1:5195'
  // Positive control: the ordinary manager refuses this exact pre-copy address.
  const original = createGitSyncManager({ bindingsFile: join(room, 'git-bindings.json'), daemonId: 'source-room:example', server })
  assert.throws(() => original.assertCanBindSource('example', workingDir), /already bound to another checkout/)
  original.closeAll()

  copyPreviewProject({ project: 'example', sourceDir, destinationDir, server })
  assert.equal(readFileSync(join(room, 'git-bindings.json'), 'utf8'), registry)
  const copiedRoom = join(destinationDir, '.source-room')
  assert.deepEqual(JSON.parse(readFileSync(join(copiedRoom, 'git-bindings.json'), 'utf8')), { example: { ...binding, sourceDir: workingDir } })
  for (const path of ['rooms/deck.qmd.json', 'working/deck.qmd', 'working/other.qmd']) {
    assert.deepEqual(readFileSync(join(copiedRoom, path)), readFileSync(join(room, path)))
  }
  const copied = createGitSyncManager({ bindingsFile: join(copiedRoom, 'git-bindings.json'), daemonId: 'source-room:example', server })
  assert.doesNotThrow(() => copied.assertCanBindSource('example', workingDir))
  copied.closeAll()
})

test('copy bootstrap admits after retained history and sentinel sequences without changing either', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-copy-sequence-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sourceDir = join(root, 'seed')
  const destinationDir = join(root, 'preview', 'projects', 'example')
  mkdirSync(join(sourceDir, '.source-lifecycle'), { recursive: true })
  const snapshot = JSON.stringify({ documents: [{ state: { id: 'shape:doc-version--sentinel', type: 'doc-version', props: { acceptSeq: 83945, sourceRevision: 'retained-head' } } }] })
  const lifecycle = JSON.stringify({ revisionLifecycle: {
    accepted: { project: 'example', acceptSeq: 83945, sourceRevision: 'retained-head' },
    later: { project: 'example', acceptSeq: 83950, sourceRevision: 'retained-later-proposal' },
  } })
  writeFileSync(join(sourceDir, 'sync-snapshot.json'), snapshot)
  writeFileSync(join(sourceDir, '.source-lifecycle', 'operations.json'), lifecycle)
  writeFileSync(join(sourceDir, 'document.qmd'), 'retained source\n')

  copyPreviewProject({ project: 'example', sourceDir, destinationDir, server: 'http://127.0.0.1:5195' })
  assert.equal(readFileSync(join(destinationDir, 'sync-snapshot.json'), 'utf8'), snapshot)
  assert.equal(readFileSync(join(destinationDir, '.source-lifecycle', 'operations.json'), 'utf8'), lifecycle)
  assert.equal(readFileSync(join(sourceDir, 'sync-snapshot.json'), 'utf8'), snapshot)
  assert.equal(readFileSync(join(sourceDir, '.source-lifecycle', 'operations.json'), 'utf8'), lifecycle)
  assert.equal(readFileSync(join(destinationDir, 'document.qmd'), 'utf8'), 'retained source\n')
  const queue = new BuildQueueStore(join(root, 'preview', 'projects', '.build-queue.sqlite'))
  try {
    assert.equal(queue.list().length, 0, 'copy bootstrap must not fabricate queue submissions')
    const { row } = queue.admit({ project: 'example', revision: 'new-edit', daemonId: 'source-room:example', branch: 'main', fractionalPriority: 0 })
    assert.equal(row.id, 83951)
  } finally { queue.close() }
})

test('a sentinel-only copy preserves a higher queue sequence when another project is copied later', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-preview-copy-sentinel-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sourceDir = join(root, 'seed')
  const projectsDir = join(root, 'preview', 'projects')
  mkdirSync(sourceDir)
  const snapshot = JSON.stringify({ documents: [{ state: { type: 'doc-version', props: { acceptSeq: 83945 } } }] })
  writeFileSync(join(sourceDir, 'sync-snapshot.json'), snapshot)
  copyPreviewProject({ project: 'example', sourceDir, destinationDir: join(projectsDir, 'example'), server: 'http://127.0.0.1:5195' })
  const first = new BuildQueueStore(join(projectsDir, '.build-queue.sqlite'))
  try {
    assert.equal(first.admit({ project: 'example', revision: 'first', daemonId: 'source-room:example', branch: 'main', fractionalPriority: 0 }).row.id, 83946)
  } finally { first.close() }
  writeFileSync(join(sourceDir, 'sync-snapshot.json'), JSON.stringify({ documents: [{ state: { type: 'doc-version', props: { acceptSeq: 10 } } }] }))
  copyPreviewProject({ project: 'other', sourceDir, destinationDir: join(projectsDir, 'other'), server: 'http://127.0.0.1:5195' })
  const next = new BuildQueueStore(join(projectsDir, '.build-queue.sqlite'))
  try {
    assert.equal(next.get('example', 'first').id, 83946)
    assert.equal(next.admit({ project: 'other', revision: 'second', daemonId: 'source-room:other', branch: 'main', fractionalPriority: 0 }).row.id, 83947)
  } finally { next.close() }
})
