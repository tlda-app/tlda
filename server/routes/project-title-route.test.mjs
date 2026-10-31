import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore } from '../lib/project-store.mjs'

// A project's title is written once by createProject and never derived from the
// document, so without an update route a renamed paper stays listed under its
// original title. These assert the route that corrects it.
//
// Authorization is not asserted here. The route carries requireOperatorWrite,
// the same guard as its archive and star siblings, and that guard resolves a
// token identity rather than reading req.authLevel -- with no token gating
// configured it admits every caller, so an assertion here would pass without
// testing anything.
test('project title can be corrected, persists, and refuses an empty or non-string title', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-title-route-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    req.authLevel = req.headers.authorization === 'Bearer read-token' ? 'read' : 'rw'
    next()
  })
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`

    const created = await fetch(base, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'fixture', title: 'Old Title', mainFile: 'main.tex', format: 'svg' }),
    })
    assert.equal(created.status, 201)

    const patch = async (body) => fetch(`${base}/fixture/title`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })

    // An empty or non-string title is refused rather than clearing the field.
    assert.equal((await patch({ title: '   ' })).status, 400)
    assert.equal((await patch({})).status, 400)
    assert.equal((await patch({ title: 42 })).status, 400)
    assert.equal((await (await fetch(`${base}/fixture`)).json()).title, 'Old Title')

    // The correction applies and persists on a fresh read.
    const ok = await patch({ title: '  A Trivial Generalization  ' })
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true, title: 'A Trivial Generalization' })
    assert.equal((await (await fetch(`${base}/fixture`)).json()).title, 'A Trivial Generalization')

    // An unknown project is a 404, not a silent success.
    assert.equal((await fetch(`${base}/no-such-project/title`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x' }),
    })).status, 404)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
