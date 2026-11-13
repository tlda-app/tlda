import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, initProjectStore } from '../lib/project-store.mjs'
import { onGlobalEvent } from '../lib/sync-rooms.mjs'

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
    const globalEvents = []
    const unsubscribeEvents = onGlobalEvent((event) => {
      if (event?.type === 'project-changed') globalEvents.push({ name: event.name })
    })

    try {
      const created = await fetch(base, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'fixture', title: 'Old Title', mainFile: 'main.tex', format: 'svg' }),
      })
      assert.equal(created.status, 201)
      globalEvents.length = 0

      const patch = async (body) => fetch(`${base}/fixture/title`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

      // An empty or non-string title is refused rather than clearing the field.
      assert.equal((await patch({ title: '   ' })).status, 400)
      assert.equal((await patch({})).status, 400)
      assert.equal((await patch({ title: 42 })).status, 400)
      assert.equal((await (await fetch(`${base}/fixture`)).json()).title, 'Old Title')
      assert.equal(globalEvents.length, 0)

      // The correction applies, persists on a fresh read, and emits project-changed.
      const ok = await patch({ title: '  A Trivial Generalization  ' })
      assert.equal(ok.status, 200)
      assert.deepEqual(await ok.json(), { ok: true, title: 'A Trivial Generalization' })
      assert.equal((await (await fetch(`${base}/fixture`)).json()).title, 'A Trivial Generalization')
      assert.equal((await (await fetch(`${base}/fixture`)).json()).titleEdited, true)
      assert.deepEqual(globalEvents, [{ name: 'fixture' }])
      globalEvents.length = 0

      // Directory operations use the owning daemon and pin the binding the form
      // actually read, rather than moving a lookalike on another machine.
      const directory = { sourceDir: '/workspace/paper', directoryName: 'paper', bindingId: 'binding-paper' }
      const requests = []
      app.locals.sendProjectSourceDaemon = async (name, operation, params) => {
        requests.push({ name, operation, params })
        if (operation === 'project-source-directory') return directory
        return { renamed: true, sourceDir: '/workspace/new-paper' }
      }
      assert.deepEqual(await (await fetch(`${base}/fixture/directory`)).json(), directory)
      const move = body => fetch(`${base}/fixture/directory`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      assert.equal((await move({ directoryName: '../elsewhere', expectedSourceDir: directory.sourceDir, bindingId: directory.bindingId })).status, 400)
      assert.equal((await move({ directoryName: 'new-paper', expectedSourceDir: directory.sourceDir })).status, 400)
      assert.equal(globalEvents.length, 0)
      const moved = await move({ directoryName: 'new-paper', expectedSourceDir: directory.sourceDir, bindingId: directory.bindingId })
      assert.equal(moved.status, 200)
      assert.deepEqual(requests.at(-1), { name: 'fixture', operation: 'project-source-rename-directory', params: {
        directoryName: 'new-paper', expectedSourceDir: directory.sourceDir, bindingId: directory.bindingId,
      } })
      assert.deepEqual(globalEvents, [{ name: 'fixture' }])
      globalEvents.length = 0
      assert.equal((await move({ destinationDir: 'relative/path', expectedSourceDir: directory.sourceDir, bindingId: directory.bindingId })).status, 400)
      assert.equal((await move({ directoryName: 'paper', destinationDir: '/course/_projects/paper', expectedSourceDir: directory.sourceDir, bindingId: directory.bindingId })).status, 400)
      const relocated = await move({ destinationDir: '/course/_projects/paper', expectedSourceDir: directory.sourceDir, bindingId: directory.bindingId })
      assert.equal(relocated.status, 200)
      assert.deepEqual(requests.at(-1), { name: 'fixture', operation: 'project-source-rename-directory', params: {
        destinationDir: '/course/_projects/paper', expectedSourceDir: directory.sourceDir, bindingId: directory.bindingId,
      } })
      assert.deepEqual(globalEvents, [{ name: 'fixture' }])

      // Plain Archive/Unarchive keeps its existing response and cannot enter the
      // completed-book Edit path or invoke a source daemon.
      const requestCount = requests.length
      const archive = archived => fetch(`${base}/fixture/archive`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived }),
      })
      const archived = await archive(true)
      assert.equal(archived.status, 200)
      assert.deepEqual(await archived.json(), { ok: true, archived: true })
      assert.equal((await fetch(`${base}/fixture/edit`, { method: 'POST' })).status, 409)
      assert.equal(requests.length, requestCount)
      const restored = await archive(false)
      assert.equal(restored.status, 200)
      assert.deepEqual(await restored.json(), { ok: true, archived: false })

      // An unknown project is a 404, not a silent success.
      assert.equal((await fetch(`${base}/no-such-project/title`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'x' }),
      })).status, 404)
    } finally {
      unsubscribeEvents()
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
