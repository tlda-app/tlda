import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { artifactDir } from './build-artifacts.mjs'
import { initProjectStore, closeProjectStore } from './project-store.mjs'
import { retainedBuildFile } from './retained-build-file.mjs'
import historyRoutes from '../routes/history.mjs'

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

test('Express 5 history router mounts and serves multi-segment retained deck and relative figure paths', async t => {
  const storeRoot = await mkdtemp(join(tmpdir(), 'retained-route-'))
  await initProjectStore(storeRoot)
  t.after(async () => {
    await closeProjectStore()
    await rm(storeRoot, { recursive: true, force: true })
  })

  const identity = { project: 'deck', root: 'decks/topic.qmd', branch: 'main', buildId: 'build-1' }
  const dir = artifactDir(identity.project, identity.root, identity.branch, identity.buildId, storeRoot)
  await mkdir(join(dir, 'output', 'decks', 'topic_files', 'figure-revealjs'), { recursive: true })
  await writeFile(join(dir, 'provenance.json'), JSON.stringify({ ...identity, sourceRevision: 'c'.repeat(40) }))
  await writeFile(join(dir, 'output', 'decks', 'topic.html'), '<!doctype html><section>slide</section>')
  await writeFile(join(dir, 'output', 'decks', 'topic_files', 'figure-revealjs', 'plot-1.svg'), '<svg/>')

  const app = express()
  app.use('/api/projects/:name/history', historyRoutes)
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}/api/projects/deck/history/retained/main/${encodeURIComponent(identity.root)}/build-1`

  const htmlRes = await fetch(`${base}/decks/topic.html`)
  assert.equal(htmlRes.status, 200)
  assert.equal(htmlRes.headers.get('x-tlda-source-revision'), 'c'.repeat(40))
  assert.equal(htmlRes.headers.get('x-tlda-build-id'), 'build-1')
  assert.equal(await htmlRes.text(), '<!doctype html><section>slide</section>')

  const assetRes = await fetch(`${base}/decks/topic_files/figure-revealjs/plot-1.svg`)
  assert.equal(assetRes.status, 200)
  assert.equal(await assetRes.text(), '<svg/>')

  const missingRes = await fetch(`${base}/decks/missing.html`)
  assert.equal(missingRes.status, 404)
})

test('retained route reads configured TLDA_PREVIEW_ARTIFACT_STORE when projectsDir and executor cache are separate', async t => {
  const projectsDir = await mkdtemp(join(tmpdir(), 'retained-projects-'))
  const executorCacheDir = await mkdtemp(join(tmpdir(), 'retained-executor-cache-'))
  const previousStore = process.env.TLDA_PREVIEW_ARTIFACT_STORE
  process.env.TLDA_PREVIEW_ARTIFACT_STORE = executorCacheDir
  await initProjectStore(projectsDir)
  t.after(async () => {
    if (previousStore === undefined) delete process.env.TLDA_PREVIEW_ARTIFACT_STORE
    else process.env.TLDA_PREVIEW_ARTIFACT_STORE = previousStore
    await closeProjectStore()
    await rm(projectsDir, { recursive: true, force: true })
    await rm(executorCacheDir, { recursive: true, force: true })
  })

  const identity = { project: 'conditioning-copy', root: 'decks/conditioning-nov12.qmd', branch: 'main', buildId: 'mwntayil-1' }
  const dir = artifactDir(identity.project, identity.root, identity.branch, identity.buildId, executorCacheDir)
  await mkdir(join(dir, 'output', 'decks'), { recursive: true })
  await writeFile(join(dir, 'provenance.json'), JSON.stringify({ ...identity, sourceRevision: 'e'.repeat(40) }))
  await writeFile(join(dir, 'output', 'decks', 'conditioning-nov12.html'), '<!doctype html><div class="reveal"><div class="slides"><section>ok</section></div></div>')

  const app = express()
  app.use('/api/projects/:name/history', historyRoutes)
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${identity.project}/history/retained/main/${encodeURIComponent(identity.root)}/${identity.buildId}/decks/conditioning-nov12.html`)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-tlda-source-revision'), 'e'.repeat(40))
  assert.equal(res.headers.get('x-tlda-build-id'), identity.buildId)
  assert.match(await res.text(), /class="reveal"/)
})
