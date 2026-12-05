import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore } from '../lib/project-store.mjs'
import projectRoutes from './projects.mjs'

test('pickers derive grouping from bindings, filter mint targets, and preserve read access', async () => {
  const root = mkdtempSync(join(tmpdir(), 'project-picker-api-'))
  const app = express()
  app.use(express.json())
  const server = createServer(app)
  try {
    await initProjectStore(root)
    for (const name of ['course', 'chapter', 'outside']) createProject({ name, documentRoots: [{ path: 'main.md', format: 'markdown' }] })
    let canReadParent = true
    app.locals.classroomStore = {
      documentAccess: name => ({ submission: name === 'course', allowed: name !== 'course' || canReadParent }),
    }
    app.locals.resolveClassroomPrincipal = () => null
    app.locals.projectPickerParents = () => ({ course: null, chapter: 'course', outside: null })
    app.locals.mintableProjectNames = async (user, machine) => {
      assert.equal(user, 'reader')
      // A machine chosen in the Mint panel decides which projects it offers.
      return machine === 'air:testing' ? new Set(['outside']) : new Set(['course', 'chapter'])
    }
    app.use('/api/projects', projectRoutes)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    const read = async (query = '') => {
      const response = await fetch(base + query)
      assert.equal(response.status, 200)
      return (await response.json()).projects
    }
    const allowed = await read()
    assert.equal(allowed.find(row => row.name === 'chapter').pickerParent, 'course')
    assert.ok(allowed.every(row => !Object.hasOwn(row, 'sourceDir') && !Object.hasOwn(row, 'parentProject')))
    assert.deepEqual((await read('?purpose=mint&user=reader')).map(row => row.name).sort(), ['chapter', 'course'])
    assert.deepEqual((await read('?purpose=mint&user=reader&machine=air%3Atesting')).map(row => row.name), ['outside'])
    assert.equal((await read()).length, 3, 'readable unbound documents remain readable')
    app.locals.projectPickerParents = () => ({ course: null, chapter: 'outside', outside: null })
    assert.equal((await read()).find(row => row.name === 'chapter').pickerParent, 'outside')
    assert.equal((await fetch(`${base}/chapter/parent`, { method: 'PATCH',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ parentProject: 'course', expectedParent: null }),
    })).status, 404, 'retired parent writer is gone')
    app.locals.projectPickerParents = () => ({ chapter: 'course' })
    canReadParent = false
    const restricted = await read()
    assert.equal(restricted.some(row => row.name === 'course'), false)
    assert.equal(restricted.find(row => row.name === 'chapter').pickerParent, null)
    assert.deepEqual((await read('?purpose=mint&user=reader')).map(row => row.name), ['chapter'])
    app.locals.mintableProjectNames = async () => { throw new Error('No connected mint machine') }
    const failed = await fetch(base + '?purpose=mint&user=reader')
    assert.equal(failed.status, 409)
    assert.match((await failed.json()).error, /No connected mint machine/)
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
