import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { copyPreviewProject } from '../cli/lib/dev-worktree.mjs'
import { createGitSyncManager } from '../daemon/git-sync-manager.mjs'
import { BuildQueueStore } from '../server/lib/build-queue-store.mjs'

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
