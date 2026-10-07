// project-cache-clear-route.test.mjs — clear-cache endpoint purges and reports.
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore, projectDir } from '../lib/project-store.mjs'

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-cache-clear-route-'))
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
  return base
}

async function makeProject(base, name) {
  const created = await fetch(base, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, mainFile: 'deck.qmd', format: 'qmd' }),
  })
  assert.equal(created.status, 201)
}

test('clear-cache purges caches, keeps content, reports removals', async t => {
  const base = await setup(t)
  await makeProject(base, 'cached')
  const dir = projectDir('cached')
  mkdirSync(join(dir, 'source/decks/.slides_cache/revealjs'), { recursive: true })
  writeFileSync(join(dir, 'source/decks/.slides_cache/revealjs/chunk.rdb'), 'x')
  mkdirSync(join(dir, 'source/_freeze'), { recursive: true })
  writeFileSync(join(dir, 'source/_freeze/a.json'), '{}')
  mkdirSync(join(dir, 'output'), { recursive: true })
  writeFileSync(join(dir, 'output/a.html'), 'html')
  writeFileSync(join(dir, 'source/deck.qmd'), 'text')

  const response = await fetch(`${base}/cached/cache/clear`, { method: 'POST' })
  assert.equal(response.status, 200)
  const body = await response.json()
  const paths = body.removed.map(entry => entry.path)
  assert.ok(paths.includes('source/decks/.slides_cache'), `missing stale cache in ${paths.join(',')}`)
  assert.ok(paths.includes('source/_freeze'))
  assert.ok(body.totalBytes > 0)
  assert.equal(existsSync(join(dir, 'source/decks/.slides_cache')), false)
  assert.equal(existsSync(join(dir, 'output/a.html')), true)
  assert.equal(existsSync(join(dir, 'source/deck.qmd')), true)
})

test('clear-cache dry run lists without deleting, unknown project 404s', async t => {
  const base = await setup(t)
  await makeProject(base, 'dry')
  const dir = projectDir('dry')
  mkdirSync(join(dir, 'source/x_cache'), { recursive: true })
  writeFileSync(join(dir, 'source/x_cache/a.rdb'), 'x')

  const dry = await fetch(`${base}/dry/cache/clear?dryRun=1`, { method: 'POST' })
  assert.equal(dry.status, 200)
  const dryBody = await dry.json()
  assert.equal(dryBody.dryRun, true)
  assert.ok(dryBody.removed.some(entry => entry.path === 'source/x_cache'))
  assert.equal(existsSync(join(dir, 'source/x_cache/a.rdb')), true)

  const missing = await fetch(`${base}/nope/cache/clear`, { method: 'POST' })
  assert.equal(missing.status, 404)
})
