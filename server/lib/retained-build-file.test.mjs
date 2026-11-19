import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { artifactDir } from './build-artifacts.mjs'
import { retainedBuildFile } from './retained-build-file.mjs'

test('exact retained build survives a newer selection; missing bytes never select or rerender', async t => {
  const storeRoot = await mkdtemp(join(tmpdir(), 'retained-read-'))
  t.after(() => rm(storeRoot, { recursive: true, force: true }))
  const identity = { project: 'deck', root: 'decks/topic.qmd', branch: 'main', storeRoot }
  for (const buildId of ['build-1', 'build-2']) {
    const dir = artifactDir(identity.project, identity.root, identity.branch, buildId, storeRoot)
    await mkdir(join(dir, 'output', 'decks'), { recursive: true })
    await writeFile(join(dir, 'provenance.json'), JSON.stringify({ ...identity, buildId, sourceRevision: buildId === 'build-1' ? 'a'.repeat(40) : 'b'.repeat(40) }))
    await writeFile(join(dir, 'output', 'decks', 'topic.html'), buildId)
    await writeFile(join(dir, '..', 'selected.json'), JSON.stringify({ buildId, root: identity.root }))
  }
  const read = () => retainedBuildFile({ ...identity, buildId: 'build-1', file: 'decks/topic.html' })
  assert.equal(await readFile((await read()).path, 'utf8'), 'build-1')
  const first = artifactDir(identity.project, identity.root, identity.branch, 'build-1', storeRoot)
  await rm(join(first, 'output'), { recursive: true })
  await assert.rejects(read(), /missing|gone|no longer/i)
})

test('retained output cannot traverse or follow a link outside its immutable tree', async t => {
  const storeRoot = await mkdtemp(join(tmpdir(), 'retained-boundary-'))
  t.after(() => rm(storeRoot, { recursive: true, force: true }))
  const identity = { project: 'deck', root: 'topic.qmd', branch: 'main', buildId: 'build-1', storeRoot }
  const dir = artifactDir(identity.project, identity.root, identity.branch, identity.buildId, storeRoot)
  await mkdir(join(dir, 'output'), { recursive: true })
  await writeFile(join(dir, 'provenance.json'), JSON.stringify({ ...identity, sourceRevision: 'a'.repeat(40) }))
  await writeFile(join(storeRoot, 'outside'), 'private')
  await symlink(join(storeRoot, 'outside'), join(dir, 'output', 'escape.html'))
  await assert.rejects(retainedBuildFile({ ...identity, file: '../provenance.json' }), /Invalid/)
  await assert.rejects(retainedBuildFile({ ...identity, file: 'escape.html' }), /escapes/)
  await assert.rejects(retainedBuildFile({ ...identity, root: 'different.qmd', file: 'index.html' }))
})
