import assert from 'node:assert/strict'
import test from 'node:test'
import { markingHomeworkHref, returnedHomeworkHref } from '../src/classroom/returnedHomeworkLink'

test('returned homework opens the assignment book page and preserves app authentication', () => {
  assert.equal(
    returnedHomeworkHref(
      'https://pic.example/?project=qtm285-course&token=read-token&workspace=classroom-gradebook&course=qtm285&student=ada',
      {
        id: 'homework-0',
        courseId: 'qtm285',
        title: 'Homework 0',
        dueAt: '2026-09-30T00:00:00.000Z',
        solutionsDocKey: 'qtm285-course',
        bookPageFile: 'homework/homework-descriptive.html',
      },
      'qtm285',
    ),
    '/docs/qtm285-course/app/homework/homework-descriptive.html?token=read-token&course=qtm285',
  )
})

test('book output prefixes are not repeated in app presentation routes', () => {
  const assignment = {
    id: 'homework-1',
    courseId: 'qtm285',
    title: 'Homework 1',
    dueAt: '2026-09-30T00:00:00.000Z',
    solutionsDocKey: 'qtm285-course',
    bookPageFile: '_book/homework/homework-calibration-solutions.html',
  }
  assert.equal(
    markingHomeworkHref('https://pic.example/?workspace=classroom-gradebook', assignment, 'qtm285', 'qtm285:student'),
    '/docs/qtm285-course/app/homework/homework-calibration-solutions.html?course=qtm285&markingStudent=qtm285%3Astudent',
  )
})

test('returned homework has no book destination until both coordinates exist', () => {
  const base = {
    id: 'homework-0',
    courseId: 'qtm285',
    title: 'Homework 0',
    dueAt: '2026-09-30T00:00:00.000Z',
  }
  assert.equal(returnedHomeworkHref('https://pic.example/', base, 'qtm285'), null)
  assert.equal(returnedHomeworkHref('https://pic.example/', { ...base, solutionsDocKey: 'qtm285-course' }, 'qtm285'), null)
})

test('publication marking and returned work use the same book page under the serving base', () => {
  const assignment = {
    id: 'homework-1', courseId: 'qtm285', title: 'Homework 1', dueAt: '2026-09-30T00:00:00.000Z',
    solutionsDocKey: 'qtm285-course', bookPageFile: '_book/homework/homework-calibration-solutions.html',
  }
  const current = 'https://pic.example/publication/app.html?workspace=classroom-gradebook&course=qtm285'
  const returned = returnedHomeworkHref(current, assignment, 'qtm285', '/publication/')
  assert.ok(returned)
  const marked = markingHomeworkHref(current, assignment, 'qtm285', 'qtm285:student', '/publication/')
  assert.ok(marked)
  for (const href of [returned, marked]) {
    const destination = new URL(href, current)
    assert.equal(destination.pathname, '/publication/app.html')
    assert.equal(destination.searchParams.get('location'), 'book/homework/homework-calibration-solutions.html')
    assert.equal(destination.searchParams.has('workspace'), false)
  }
  assert.equal(new URL(marked, current).searchParams.get('markingStudent'), 'qtm285:student')
  assert.equal(new URL(returned, current).searchParams.has('markingStudent'), false)
  const rehearsal = new URL(returnedHomeworkHref(current, assignment, 'qtm285', '/pages-topology-test/')!, current)
  assert.equal(rehearsal.pathname, '/pages-topology-test/app.html')
  assert.equal(rehearsal.searchParams.get('location'), 'book/homework/homework-calibration-solutions.html')
})
