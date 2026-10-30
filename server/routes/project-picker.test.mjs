import assert from 'node:assert/strict'
import test from 'node:test'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore, readProject, projectDir, sourceDir } from '../lib/project-store.mjs'
import { onGlobalEvent } from '../lib/sync-rooms.mjs'
import projectRoutes from './projects.mjs'

const baseFor = server => `http://127.0.0.1:${server.address().port}/api/projects`

test('project picker metadata preserves readable identities and never exposes an unreadable parent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'project-picker-api-'))
  const app = express()
  app.use(express.json())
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
    app.locals.projectPickerParents = () => ({ chapter: 'outside' })
    assert.equal((await fetch(`${baseFor(server)}/chapter/parent`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parentProject: 'course', expectedParent: null }),
    })).status, 200)
    assert.equal((await read()).find(row => row.name === 'chapter').pickerParent, 'course')
    canReadParent = false
    const restricted = await read()
    assert.equal(restricted.some(row => row.name === 'course'), false)
    assert.equal(restricted.find(row => row.name === 'chapter').pickerParent, null)
    assert.equal(restricted.find(row => row.name === 'chapter').parentProject, null)
    await fetch(`${baseFor(server)}/chapter/parent`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parentProject: null, expectedParent: 'course' }),
    })
    delete app.locals.projectPickerParents
    assert.ok((await read()).every(row => !Object.hasOwn(row, 'pickerParent')))
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})

test('parent association persists without source activation and refuses stale or cyclic edits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'project-parent-association-'))
  const app = express()
  app.use(express.json())
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  const events = []
  const unsubscribe = onGlobalEvent(event => events.push(event))
  try {
    await initProjectStore(root)
    for (const name of ['course', 'chapter', 'outside']) {
      createProject({ name, mainFile: 'main.md', format: 'markdown' })
      writeFileSync(join(sourceDir(name), 'main.md'), `# ${name}\nRetained source.\n`)
    }
    const chapterBefore = await readProject('chapter')
    const courseBefore = await readProject('course')
    const filesBefore = readdirSync(projectDir('chapter')).sort()
    const sourceBefore = readFileSync(join(sourceDir('chapter'), 'main.md'), 'utf8')
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    const patch = async (name, body) => {
      const response = await fetch(`${base}/${name}/parent`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    }
    assert.deepEqual(await patch('chapter', { parentProject: 'course', expectedParent: null, sourceOwner: 'outside', documentRoots: ['bad.md'] }), {
      status: 200, body: { ok: true, parentProject: 'course', changed: true },
    })
    const chapterAfter = await readProject('chapter')
    assert.deepEqual(chapterAfter, { ...chapterBefore, parentProject: 'course' })
    assert.deepEqual(await readProject('course'), courseBefore)
    assert.deepEqual(readdirSync(projectDir('chapter')).sort(), filesBefore)
    assert.equal(readFileSync(join(sourceDir('chapter'), 'main.md'), 'utf8'), sourceBefore)
    assert.deepEqual(events.map(event => event.type), ['project-parent-changed'])

    assert.equal((await patch('chapter', { parentProject: 'outside', expectedParent: null })).status, 409)
    assert.equal((await patch('course', { parentProject: 'chapter', expectedParent: null })).status, 409)
    assert.equal((await patch('chapter', { parentProject: 'absent', expectedParent: 'course' })).status, 404)
    assert.equal((await patch('chapter', { parentProject: 'course' })).status, 400)
    assert.equal((await patch('chapter', { parentProject: '../course', expectedParent: 'course' })).status, 400)
    assert.equal((await patch('chapter', { parentProject: 'course', expectedParent: 'course' })).body.changed, false)
    assert.equal(events.length, 1)

    const concurrent = await Promise.all([
      patch('course', { parentProject: 'outside', expectedParent: null }),
      patch('outside', { parentProject: 'course', expectedParent: null }),
    ])
    assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 409])
    assert.equal(events.length, 2)

    await closeProjectStore()
    await initProjectStore(root)
    assert.deepEqual(await readProject('chapter'), chapterAfter)
    assert.equal(events.length, 2)
    const listed = await (await fetch(base)).json()
    assert.equal(listed.projects.find(project => project.name === 'chapter').pickerParent, 'course')
    assert.deepEqual(await patch('chapter', { parentProject: null, expectedParent: 'course' }), {
      status: 200, body: { ok: true, parentProject: null, changed: true },
    })
  } finally {
    unsubscribe()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
