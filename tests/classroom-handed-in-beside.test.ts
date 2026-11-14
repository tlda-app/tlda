import assert from 'node:assert/strict'
import test from 'node:test'
import { handedInBeside } from '../src/classroom/handedInBeside'

// The page-info declaration Preview serves for a posted solution, and the
// assignment record setup writes, in the shapes the Classroom reader receives.
const assignment = { id: 'hw-bootstrap', courseId: 'course', title: 'Homework: Bootstrap', dueAt: null,
  solutionsDocKey: 'qtm285-book', bookPageFile: '_book/homework/homework-bootstrap.html' }
const solution = { documentKey: 'qtm285-book', file: 'static/book/homework/homework-bootstrap-solutions.html',
  variant: 'solutions', source: { file: 'homework/homework-bootstrap.qmd' } }
const submission = { assignmentId: 'hw-bootstrap', studentId: 'student-1', contentRef: 'submission-abc', submittedAt: '2026-11-01T00:00:00Z',
  gradingStatus: 'returned' as const, feedback: [], pagePath: 'homework-bootstrap.html' }

test('a student reading the posted solution of their handed-in homework gets their own page beside it', () => {
  assert.deepEqual(handedInBeside(solution, 'student', assignment, submission),
    { documentKey: 'submission-abc', file: 'homework-bootstrap.html', width: 1041, height: 1000 })
})

test('the pairing is only for a student on the solution of the homework they handed in', () => {
  assert.equal(handedInBeside(solution, 'instructor', assignment, submission), null)
  assert.equal(handedInBeside(solution, undefined, assignment, submission), null)
  assert.equal(handedInBeside(solution, 'student', assignment, null), null)
  assert.equal(handedInBeside(solution, 'student', undefined, submission), null)
  assert.equal(handedInBeside(solution, 'student', assignment, { ...submission, assignmentId: 'other' }), null)
  assert.equal(handedInBeside(solution, 'student', assignment, { ...submission, pagePath: null }), null)
  assert.equal(handedInBeside(solution, 'student', assignment, { ...submission, pagePath: 'handin.pdf' }), null)
})

test('the homework handout and other pages are not solutions, so they stay one page', () => {
  const handout = { documentKey: 'qtm285-book', file: 'static/book/homework/homework-bootstrap.html', source: { file: 'homework/homework-bootstrap.qmd' } }
  assert.equal(handedInBeside(handout, 'student', assignment, submission), null)
  const otherSolution = { ...solution, file: 'static/book/homework/homework-calibration-solutions.html', source: { file: 'homework/homework-calibration.qmd' } }
  assert.equal(handedInBeside(otherSolution, 'student', assignment, submission), null)
})
