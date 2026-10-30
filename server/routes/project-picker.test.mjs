import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore } from '../lib/project-store.mjs'
import projectRoutes from './projects.mjs'

test('project picker metadata preserves readable identities and never exposes an unreadable parent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'project-picker-api-'))
  const app = express()
  const server = createServer(app)
  try {
    await initProjectStore(root)
    for (const name of ['course', 'chapter', 'outside']) {
      createProject({ name, mainFile: 'main.md', format: 'markdown' })
    }
    let canReadParent = true
    app.locals.classroomStore = {
      documentAccess: name => ({ submission: name === 'course', allowed: name !== 'course' || canReadParent }),
    }
    app.locals.resolveClassroomPrincipal = () => null
    app.locals.projectPickerParents = () => ({ course: null, chapter: 'course', outside: null })
    app.use('/api/projects', projectRoutes)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const read = async () => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects`)
      assert.equal(response.status, 200)
      return (await response.json()).projects
    }
    const allowed = await read()
    assert.equal(allowed.find(row => row.name === 'chapter').pickerParent, 'course')
    assert.equal(allowed.find(row => row.name === 'outside').pickerParent, null)
    assert.ok(allowed.every(row => !Object.hasOwn(row, 'sourceDir')))
    canReadParent = false
    const restricted = await read()
    assert.equal(restricted.some(row => row.name === 'course'), false)
    assert.equal(restricted.find(row => row.name === 'chapter').pickerParent, null)
    delete app.locals.projectPickerParents
    assert.ok((await read()).every(row => !Object.hasOwn(row, 'pickerParent')))
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
