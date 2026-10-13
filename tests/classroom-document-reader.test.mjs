import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Exercise the person admission gate with operator gating enabled. These
// checks supplement the real course/browser check; no document is rendered here.
const config = mkdtempSync(join(tmpdir(), 'tlda-classroom-reader-'))
writeFileSync(join(config, 'server.yaml'), 'tokenGating: true\ntokensFromEnvironmentOnly: true\n')
process.env.TLDA_CONFIG_DIR = config
process.env.TLDA_TOKEN_RW = 'reader-test-operator'
const { initAuth } = await import('../server/lib/auth.mjs')
const { ClassroomStore } = await import('../server/lib/classroom-store.mjs')
const { requireClassroomDocumentReader } = await import('../server/routes/classroom.mjs')
initAuth()

const store = new ClassroomStore(':memory:')
for (const courseId of ['course', 'other-course']) {
  store.upsertCourse({ id: courseId, title: courseId, preferredName: 'Instructor' })
  store.registerInstructor({ courseId, displayName: 'Instructor', universityLogin: 'teacher', token: `${courseId}-instructor` })
}
store.upsertStudent({ id: 'student', courseId: 'course', displayName: 'Student', enrollmentToken: 'student-token' })
store.upsertAssignment({ id: 'homework', courseId: 'course', title: 'Homework', dueAt: '2026-09-01T00:00:00Z',
  solutionsDocKey: 'course-book', bookPageFile: 'homework/moments.html' })
store.submit({ assignmentId: 'homework', studentId: 'student', contentRef: 'submission-homework-student' })
after(() => { store.close(); rmSync(config, { recursive: true, force: true }) })

function read({ token = 'course-instructor', name = 'course-book', method = 'GET', ...options } = {}) {
  const req = { app: { locals: { classroomStore: store } }, method, url: '/', query: {},
    params: { name }, headers: token ? { 'x-tlda-student-token': token } : {} }
  let status = null
  const res = { status(code) { status = code; return this }, json() { return this } }
  requireClassroomDocumentReader(req, res, () => { status = 200 }, name, options)
  return status
}

const bookIndex = ['_book/index.html', '_book/chapters/moments.html', '_book/homework/moments.html']

test('the registered course instructor can load its full book index, without opening other page bodies', () => {
  assert.equal(read({ metadata: true, solutionPages: bookIndex }), 200)
  assert.equal(read({ metadata: true, solutionPages: bookIndex, method: 'HEAD' }), 200)
  assert.equal(read({ solutionPages: bookIndex }), 401, 'a page body is not metadata')
  assert.equal(read({ metadata: true, solutionPages: bookIndex, method: 'POST' }), 401)
  assert.equal(read(), 401, 'source/history callers do not opt into metadata admission')
  assert.equal(read({ metadata: true, solutionPages: [...bookIndex, 'homework/moments.qmd'] }), 401)
})

test('full book metadata admission remains scoped to the actual course instructor', () => {
  for (const token of [null, 'other-course-instructor', 'student-token']) {
    assert.equal(read({ token, metadata: true, solutionPages: bookIndex }), 401, String(token))
  }
  assert.equal(read({ name: 'unrelated-book', metadata: true, solutionPages: bookIndex }), 401)
})

test('registered homework admits the actual _book output prefix and preserves the submitted student boundary', () => {
  for (const token of ['course-instructor', 'student-token']) {
    assert.equal(read({ token, solutionPages: ['_book/homework/moments.html'] }), 200)
    assert.equal(read({ token, solutionPages: ['app/homework/moments.html'] }), 200)
    assert.equal(read({ token, solutionPages: ['_book/chapters/moments.html'] }), 401)
  }
  assert.equal(read({ token: null, solutionPages: ['_book/homework/moments.html'] }), 401)
})
