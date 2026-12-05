import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { createClassroomRouter } from '../server/routes/classroom.mjs'

// `tlda classroom login` and `tlda classroom repair` reach the classroom over
// the bearer alone, from a shell, with no instructor session. Gating is off in
// this process (no initAuth), so `resolveIdentity` answers operator for any
// token; the routes still require one to be PRESENTED, which is what keeps
// them off the path a classroom browser takes.
async function serve(store) {
  const app = express()
  app.use(express.json())
  app.use('/api/classroom', createClassroomRouter({ store, resolvePrincipal: () => null }))
  const server = await new Promise(resolve => { const l = app.listen(0, '127.0.0.1', () => resolve(l)) })
  return { server, base: `http://127.0.0.1:${server.address().port}/api/classroom` }
}
const post = (url, body, bearer) => fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
  body: JSON.stringify(body),
})
const execFile = promisify(execFileCallback)

test('instructor-recovery over a presented bearer rotates the token and mints a redeemable handoff', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-classroom-recovery-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Skip', universityLogin: 'skip', token: 'old-secret' })
  store.upsertAssignment({ id: 'hw1', courseId: 'qtm285', title: 'Homework 1', dueAt: '2026-10-01T20:00:00Z', solutionsDocKey: 'hw1-solutions', bookPageFile: 'homework/hw1.html' })
  const { server, base } = await serve(store)
  try {
    const noBearer = await post(`${base}/courses/qtm285/instructor-recovery`, {})
    assert.equal(noBearer.status, 401)
    assert.ok(store.instructorForToken('old-secret'), 'a refused call rotates nothing')

    const unknownCourse = await post(`${base}/courses/nope/instructor-recovery`, {}, 'bearer')
    assert.equal(unknownCourse.status, 404)

    const minted = await post(`${base}/courses/qtm285/instructor-recovery`, {}, 'bearer')
    assert.equal(minted.status, 201)
    const body = await minted.json()
    assert.equal(body.instructor.id, 'qtm285:skip')
    assert.equal(body.token, undefined, 'no token value leaves the server')
    assert.equal(new URL(body.handoffUrl).pathname, '/docs/hw1-solutions/app/homework/hw1.html')
    assert.equal(new URL(body.handoffUrl).searchParams.has('workspace'), false)
    assert.equal(store.instructorForToken('old-secret'), null, 'the old token no longer resolves')
    const code = new URL(body.handoffUrl).searchParams.get('handoff')
    assert.ok(code, `handoff URL carries the code: ${body.handoffUrl}`)

    const redeemed = await post(`${base}/courses/qtm285/instructor-handoff/redeem`, { transferCode: code })
    assert.equal(redeemed.status, 200)
    assert.equal((await redeemed.json()).instructor.id, 'qtm285:skip')
    const replay = await post(`${base}/courses/qtm285/instructor-handoff/redeem`, { transferCode: code })
    assert.equal(replay.status, 409, 'single use')

    store.registerInstructor({ courseId: 'qtm285', displayName: 'TA', universityLogin: 'ta', token: 'ta-secret' })
    const ambiguous = await post(`${base}/courses/qtm285/instructor-recovery`, {}, 'bearer')
    assert.equal(ambiguous.status, 400)
    assert.deepEqual((await ambiguous.json()).instructors.sort(), ['skip', 'ta'])
    const named = await post(`${base}/courses/qtm285/instructor-recovery`, { universityLogin: 'TA' }, 'bearer')
    assert.equal(named.status, 201)
    assert.equal((await named.json()).instructor.id, 'qtm285:ta')
    assert.equal(store.instructorForToken('ta-secret'), null)
    const missing = await post(`${base}/courses/qtm285/instructor-recovery`, { universityLogin: 'nobody' }, 'bearer')
    assert.equal(missing.status, 404)
  } finally {
    server.close()
  }
})

test('recovery names ambiguous marking destinations before rotating identity, and CLI assignment selects one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-classroom-recovery-choice-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Skip', universityLogin: 'skip', token: 'old-secret' })
  const { server, base } = await serve(store)
  try {
    const none = await post(`${base}/courses/qtm285/instructor-recovery`, {}, 'bearer')
    assert.equal(none.status, 400)
    assert.match((await none.json()).error, /0 assignments with a solution book destination/)
    store.upsertAssignment({ id: 'hw0', courseId: 'qtm285', title: 'Unbuilt', dueAt: '2026-09-01T20:00:00Z' })
    for (const id of ['hw1', 'hw2']) store.upsertAssignment({ id, courseId: 'qtm285', title: id, dueAt: '2026-10-01T20:00:00Z', solutionsDocKey: `${id}-solutions`, bookPageFile: `homework/${id}.html` })
    const ambiguous = await post(`${base}/courses/qtm285/instructor-recovery`, {}, 'bearer')
    assert.equal(ambiguous.status, 400)
    const refused = await ambiguous.json()
    for (const id of ['hw1', 'hw2']) assert.ok(refused.error.includes(`tlda classroom login --course qtm285 --assignment ${id}`))
    for (const [assignment, status] of [['hw0', 409], ['elsewhere', 400]]) {
      const invalid = await post(`${base}/courses/qtm285/instructor-recovery`, { assignment }, 'bearer')
      assert.equal(invalid.status, status)
    }
    assert.ok(store.instructorForToken('old-secret'), 'destination refusals do not rotate the token')
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM instructor_browser_handoffs').get().n, 0)
    const { stdout } = await execFile(process.execPath, [fileURLToPath(new URL('../cli/tlda.mjs', import.meta.url)),
      'classroom', 'login', '--server', base.replace(/\/api\/classroom$/, ''), '--token', 'bearer', '--course', 'qtm285', '--assignment', 'hw2'], { timeout: 30000 })
    const destination = new URL(stdout.match(/https?:\/\/\S+/)[0])
    assert.equal(destination.pathname, '/docs/hw2-solutions/app/homework/hw2.html')
    assert.equal(destination.searchParams.has('workspace'), false)
    assert.ok(destination.searchParams.get('handoff'))
    assert.equal(store.instructorForToken('old-secret'), null)
  } finally {
    await new Promise(resolve => server.close(resolve))
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('repair-link over a presented bearer mints a student transfer; without one it stays instructor-gated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-classroom-repair-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.registerStudent({ courseId: 'qtm285', preferredName: 'Ada', universityLogin: 'ada', enrollmentToken: 'ada-secret' })
  const { server, base } = await serve(store)
  try {
    const gated = await post(`${base}/courses/qtm285/students/qtm285:ada/repair-link`, {})
    assert.equal(gated.status, 401, 'no bearer, no principal: the gate answers')

    const minted = await post(`${base}/courses/qtm285/students/qtm285:ada/repair-link`, { project: 'homework-setup' }, 'bearer')
    assert.equal(minted.status, 201)
    const body = await minted.json()
    assert.equal(body.student.id, 'qtm285:ada')
    const url = new URL(body.repairUrl)
    assert.equal(url.searchParams.get('project'), 'homework-setup')
    assert.ok(url.searchParams.get('transfer') || url.searchParams.get('code') || url.search.length > 0, body.repairUrl)

    const unknown = await post(`${base}/courses/qtm285/students/qtm285:nobody/repair-link`, {}, 'bearer')
    assert.equal(unknown.status, 404)
  } finally {
    server.close()
  }
})

test('attaching a built solutions project to an assignment over the bearer makes it markable', async () => {
  const { closeProjectStore, createProject, initProjectStore, updateProject } = await import('../server/lib/project-store.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-classroom-attach-'))
  await initProjectStore(path.join(dir, 'projects'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.upsertAssignment({ id: 'hw3', courseId: 'qtm285', title: 'Homework 3', dueAt: '2026-10-01T20:00:00Z', sourceDocKey: 'hw3-source' })
  createProject({ name: 'hw3-solutions', title: 'HW3 solutions', documentRoots: ['homework/hw3.qmd'] })
  await updateProject('hw3-solutions', { pageFiles: ['homework/hw3.html'] })
  createProject({ name: 'two-pages', title: 'Two pages', documentRoots: ['index.qmd'] })
  await updateProject('two-pages', { pageFiles: ['a.html', 'b.html'] })
  const { server, base } = await serve(store)
  try {
    const listed = await fetch(`${base}/courses/qtm285/assignments`, { headers: { authorization: 'Bearer bearer' } })
    assert.equal(listed.status, 200)
    assert.equal((await listed.json()).assignments[0].solutionsDocKey, null)
    const gatedList = await fetch(`${base}/courses/qtm285/assignments`)
    assert.equal(gatedList.status, 401)

    const noBearer = await post(`${base}/courses/qtm285/assignments/hw3/solutions`, { solutionsDocKey: 'hw3-solutions' })
    assert.equal(noBearer.status, 401)
    const wrongCourse = await post(`${base}/courses/other/assignments/hw3/solutions`, { solutionsDocKey: 'hw3-solutions' }, 'bearer')
    assert.equal(wrongCourse.status, 404)
    const noProject = await post(`${base}/courses/qtm285/assignments/hw3/solutions`, { solutionsDocKey: 'nope' }, 'bearer')
    assert.equal(noProject.status, 404)
    const ambiguous = await post(`${base}/courses/qtm285/assignments/hw3/solutions`, { solutionsDocKey: 'two-pages' }, 'bearer')
    assert.equal(ambiguous.status, 400)
    assert.deepEqual((await ambiguous.json()).pages, ['a.html', 'b.html'])
    const wrongPage = await post(`${base}/courses/qtm285/assignments/hw3/solutions`, { solutionsDocKey: 'two-pages', bookPageFile: 'c.html' }, 'bearer')
    assert.equal(wrongPage.status, 400)

    const attached = await post(`${base}/courses/qtm285/assignments/hw3/solutions`, { solutionsDocKey: 'hw3-solutions' }, 'bearer')
    assert.equal(attached.status, 200)
    const row = await attached.json()
    assert.equal(row.solutionsDocKey, 'hw3-solutions')
    assert.equal(row.bookPageFile, 'homework/hw3.html')
    assert.equal(row.sourceDocKey, 'hw3-source', 'the rest of the row is kept')
    assert.equal(store.getAssignment('hw3').bookPageFile, 'homework/hw3.html')
  } finally {
    server.close()
    await closeProjectStore()
  }
})
