// `tlda project clear-cache` reported "No compiler caches held" for
// balancing-act while the build executor's workspace held a stale
// build-cache/main.aux and main.bbl from a different \documentclass layout,
// which broke every build with 100 errors. The executor keeps its own copy of
// the carried caches, warm for as long as its seed marker names the published
// head, so rebuilding the same revision carried the stale files forever. The
// clear now stamps the project record the next job carries, and the executor
// discards a cache seeded before that stamp.
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore, readProject } from '../lib/project-store.mjs'
import { cacheFromInstance, reconcileCache, readSeedMarker, SEED_MARKER } from '../lib/build-executor-cache.mjs'

const REVISION = 'a'.repeat(40)

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-cache-clear-executor-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.authLevel = 'rw'; next() })
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  await initProjectStore(join(root, 'projects'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/projects`
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  const created = await fetch(base, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'balancing-act', mainFile: 'main.tex' }),
  })
  assert.equal(created.status, 201, await created.text())
  // The executor's workspace for this project, seeded for the published head,
  // holding the stale LaTeX state.
  const workspace = join(root, 'executor-cache', 'balancing-act')
  mkdirSync(join(workspace, 'build-cache'), { recursive: true })
  writeFileSync(join(workspace, 'build-cache', 'main.aux'), '\\relax % written for the old \\documentclass layout\n')
  writeFileSync(join(workspace, 'build-cache', 'main.bbl'), '\\begin{thebibliography}{1}\n')
  writeFileSync(join(workspace, SEED_MARKER), JSON.stringify({ version: 1, revision: REVISION }))
  return { base, root, workspace }
}

// What the executor does when a job arrives, with the record the job carries.
async function nextJob(workspace) {
  const project = await readProject('balancing-act')
  return reconcileCache(workspace, REVISION, null, { clearedAt: project?.compilerCacheClearedAt || null })
}

test('without a clear, a same-revision rebuild keeps the stale LaTeX build cache', async t => {
  const { workspace } = await setup(t)
  const cache = await nextJob(workspace)
  assert.equal(cache.warm, true)
  assert.equal(existsSync(join(workspace, 'build-cache', 'main.aux')), true)
})

test('after clear-cache, the next build discards the executor\'s stale LaTeX build cache, then warms again', async t => {
  const { base, root, workspace } = await setup(t)
  const response = await fetch(`${base}/balancing-act/cache/clear`, { method: 'POST' })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.executorWorkspace?.discardedAtNextBuild, true, JSON.stringify(body))
  assert.match(body.executorWorkspace.clearedAt, /^\d{4}-\d\d-\d\dT/)

  const cache = await nextJob(workspace)
  assert.equal(cache.warm, false, JSON.stringify(cache))
  assert.match(cache.reason, /compiler caches were cleared at/)
  assert.equal(existsSync(join(workspace, 'build-cache', 'main.aux')), false, 'the stale .aux is gone')
  assert.equal(existsSync(join(workspace, 'build-cache', 'main.bbl')), false, 'the stale .bbl is gone')

  // That build hands its fresh tree back; the cache now records the clear it
  // honoured, so the build after it is warm again rather than cold forever.
  const instance = join(root, 'instance')
  mkdirSync(join(instance, 'build-cache'), { recursive: true })
  writeFileSync(join(instance, 'build-cache', 'main.aux'), '\\relax % fresh\n')
  cacheFromInstance(workspace, instance, REVISION, { clearedAt: body.executorWorkspace.clearedAt })
  assert.equal(readSeedMarker(workspace).clearedAt, body.executorWorkspace.clearedAt)
  const after = await nextJob(workspace)
  assert.equal(after.warm, true, JSON.stringify(after))
  assert.equal(existsSync(join(workspace, 'build-cache', 'main.aux')), true)
})

test('a dry run stamps nothing and says the executor copy would go', async t => {
  const { base, workspace } = await setup(t)
  const response = await fetch(`${base}/balancing-act/cache/clear?dryRun=1`, { method: 'POST' })
  const body = await response.json()
  assert.deepEqual(body.executorWorkspace, { discardedAtNextBuild: false, clearedAt: null })
  assert.equal((await readProject('balancing-act')).compilerCacheClearedAt, undefined)
  assert.equal((await nextJob(workspace)).warm, true)
})
