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
    markingHomeworkHref('https://pic.example/?workspace=classroom-gradebook', assignment, 'qtm285'),
    '/docs/qtm285-course/app/homework/homework-calibration-solutions.html?course=qtm285&marking=1',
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
  const pages = [{ file: 'static/book/homework/homework-calibration-solutions.html', source: { file: 'homework/homework-calibration.qmd' }, variant: 'solutions' }]
  const returned = returnedHomeworkHref(current, assignment, 'qtm285', '/publication/', pages)
  assert.ok(returned)
  const marked = markingHomeworkHref(current, assignment, 'qtm285', '/publication/', pages)
  assert.ok(marked)
  for (const href of [returned, marked]) {
    const destination = new URL(href, current)
    assert.equal(destination.pathname, '/publication/app.html')
    assert.equal(destination.searchParams.get('location'), 'static/book/homework/homework-calibration-solutions.html')
    assert.equal(destination.searchParams.has('workspace'), false)
  }
  // The marking entry names the homework and what it is opened for, never a
  // student; returned work is the same page without that.
  assert.equal(new URL(marked, current).searchParams.has('marking'), true)
  assert.equal(new URL(marked, current).searchParams.has('markingStudent'), false)
  assert.equal(new URL(returned, current).searchParams.has('marking'), false)
  const rehearsal = new URL(returnedHomeworkHref(current, assignment, 'qtm285', '/pages-topology-test/', pages)!, current)
  assert.equal(rehearsal.pathname, '/pages-topology-test/app.html')
  assert.equal(rehearsal.searchParams.get('location'), 'static/book/homework/homework-calibration-solutions.html')
})

test('unpublished private solutions use explicit backend coordinates without guessing public metadata', () => {
  const assignment = { id: 'homework', courseId: 'course', title: 'Homework', dueAt: '', solutionsDocKey: 'course-book', bookPageFile: 'homework/original.html' }
  const pages = [{ file: 'static/book/render-17.html', source: { file: 'homework/original.qmd' }, variant: 'solutions' }]
  const current = 'https://example.com/site/app.html?workspace=classroom-gradebook'
  const before = JSON.stringify(assignment)
  for (const metadata of [undefined, [pages[0], pages[0]]]) {
    const href = returnedHomeworkHref(current, assignment, 'course', '/site/', metadata)!
    const url = new URL(href, current)
    assert.equal(url.pathname, '/site/app.html')
    assert.equal(url.searchParams.get('privateProject'), assignment.solutionsDocKey)
    assert.equal(url.searchParams.get('location'), assignment.bookPageFile)
  }
  const href = markingHomeworkHref(current, assignment, 'course', '/site/', pages)!
  assert.equal(new URL(href, current).searchParams.get('location'), pages[0].file)
  assert.equal(JSON.stringify(assignment), before)
})

test('returned work from a file-host student workspace stays in that shell and carries no identity token', () => {
  const assignment = { id: 'homework', courseId: 'course', title: 'Homework', dueAt: '', solutionsDocKey: 'private-solutions', bookPageFile: '_book/homework/original.html' }
  const current = 'https://pages.example.test/site/app.html?workspace=classroom-work&assignment=homework&token=operator&classroomToken=student&name=identity'
  const result = new URL(returnedHomeworkHref(current, assignment, 'course')!, current)
  assert.equal(result.pathname, '/site/app.html')
  assert.equal(result.searchParams.get('privateProject'), 'private-solutions')
  assert.equal(result.searchParams.get('location'), assignment.bookPageFile)
  for (const key of ['workspace', 'assignment', 'token', 'classroomToken', 'name']) assert.equal(result.searchParams.has(key), false)
})
