import test from 'node:test'
import assert from 'node:assert/strict'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'

// A submission carries its own rendered page path, so the marking surface
// stops addressing a student's answer through the build system. Null means
// "ask the project" — the only behaviour that ever existed.

function course() {
  const store = new ClassroomStore(':memory:')
  store.upsertCourse({ id: 'c', title: 'C', preferredName: 'Instructor' })
  store.upsertStudent({ id: 'ada', courseId: 'c', displayName: 'Ada', enrollmentToken: 'a' })
  store.upsertStudent({ id: 'bo', courseId: 'c', displayName: 'Bo', enrollmentToken: 'b' })
  store.upsertAssignment({ id: 'hw', courseId: 'c', title: 'HW', dueAt: '2026-09-12' })
  return store
}

test('submit stores a page path and reads it back on every read site', () => {
  const store = course()
  store.submit({ assignmentId: 'hw', studentId: 'ada', contentRef: 'sub-ada', answerIds: ['ans-p1'], pagePath: 'homework/hw-ada.html' })
  assert.equal(store.getSubmission('hw', 'ada').pagePath, 'homework/hw-ada.html')
  const answer = store.problems('hw').problems[0].answers.find(row => row.studentId === 'ada')
  assert.equal(answer.pagePath, 'homework/hw-ada.html')
  const cell = store.status('c').rows.find(row => row.id === 'ada').assignments[0]
  assert.equal(cell.pagePath, 'homework/hw-ada.html')
})

test('absent a page path every read site says null, as before', () => {
  const store = course()
  store.submit({ assignmentId: 'hw', studentId: 'ada', contentRef: 'sub-ada', answerIds: ['ans-p1'] })
  assert.equal(store.getSubmission('hw', 'ada').pagePath, null)
  const answers = store.problems('hw').problems[0].answers
  assert.equal(answers.find(row => row.studentId === 'ada').pagePath, null)
  assert.equal(answers.find(row => row.studentId === 'bo').pagePath, null)
  const cell = store.status('c').rows.find(row => row.id === 'ada').assignments[0]
  assert.equal(cell.pagePath, null)
})

test('re-submitting without a page path clears it, like every other field', () => {
  const store = course()
  store.submit({ assignmentId: 'hw', studentId: 'ada', contentRef: 'sub-ada', answerIds: ['ans-p1'], pagePath: 'homework/hw-ada.html' })
  store.submit({ assignmentId: 'hw', studentId: 'ada', contentRef: 'sub-ada', answerIds: ['ans-p1'] })
  assert.equal(store.getSubmission('hw', 'ada').pagePath, null)
})
