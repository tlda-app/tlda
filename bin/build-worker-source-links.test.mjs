import assert from 'node:assert/strict'
import test from 'node:test'

import { sourceLinksForRevision } from './build-worker.mjs'

// The worker reads the revision's link table out of git modes and threads it
// to the qmd scope decision as `sourceLinks`. The lifecycle stand-ins follow
// the real store's shapes: `readRevision` returns `{ files: [{ path, mode }]
// }`, `readRevisionFiles` returns a Map of path to Buffer.
const lifecycleFor = (files, blobs = {}) => ({
  async readRevision() { return { id: 'revision', files } },
  async readRevisionFiles(_revision, paths) {
    return new Map(paths.map(path => [path, blobs[path] ?? null]))
  },
})

test('the worker link table maps every mode-120000 entry to its target', async () => {
  const lifecycle = lifecycleFor(
    [
      { path: 'chapters/shared-code.qmd', mode: '120000' },
      { path: 'shared/shared-code.qmd', mode: '100644' },
      { path: 'run.sh', mode: '100755' },
    ],
    { 'chapters/shared-code.qmd': Buffer.from('../shared/shared-code.qmd') },
  )
  assert.deepEqual(
    await sourceLinksForRevision('course', lifecycle, 'revision'),
    { 'chapters/shared-code.qmd': '../shared/shared-code.qmd' },
  )
})

test('the worker link table is null when the revision holds no links', async () => {
  const lifecycle = lifecycleFor([{ path: 'index.qmd', mode: '100644' }])
  assert.equal(await sourceLinksForRevision('course', lifecycle, 'revision'), null)
})

test('the worker link table degrades to null rather than failing the build', async () => {
  const unreadable = {
    async readRevision() { throw new Error('git is away') },
    async readRevisionFiles() { throw new Error('unreachable') },
  }
  assert.equal(await sourceLinksForRevision('course', unreadable, 'revision'), null)
  const missingBlob = lifecycleFor([{ path: 'chapters/ghost.qmd', mode: '120000' }], {})
  assert.equal(await sourceLinksForRevision('course', missingBlob, 'revision'), null)
})
