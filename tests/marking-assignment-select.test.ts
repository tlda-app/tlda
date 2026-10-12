/**
 * Which assignment the marking surface binds, when the opened document holds
 * more than one homework page.
 *
 * Measured on the live course book: a deep link to week1's calibration
 * chapter rendered 13 pick controls while the app fetched week0's problems,
 * because the matcher scanned every page of the 86-page book document and
 * returned the first assignment with any page in it. The opened page selects
 * the assignment; the whole-document scan is only the fallback for views
 * with no routed page.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assignmentForOpenedPage,
  documentIsAssignmentPage,
  type BookPageHolder,
  type PagedDocument,
} from '../src/classroom/assignmentMatch'

function assignment(id: string, bookPageFile: string | null): BookPageHolder & { id: string } {
  return { id, bookPageFile }
}

const ASSIGNMENTS = [
  assignment('week0-homework', 'homework/homework-descriptive.html'),
  assignment('week1-homework', 'homework/homework-calibration.html'),
  assignment('week3-homework', 'homework/homework-bootstrap.html'),
  assignment('week4-homework', null),
]

// Page srcs shaped like the real book document's: project-relative paths
// under the docs base, carrying the viewer query string.
function bookDocument(): PagedDocument {
  const src = (file: string) => `https://example.com/docs/course-book/_book/${file}?token=x`
  return {
    pages: [
      { src: src('homework/homework-descriptive.html') },
      { src: src('homework/homework-calibration.html') },
      { src: src('homework/homework-bootstrap.html') },
    ],
  }
}

test('the old all-pages scan binds week0 on week1\u2019s chapter: the bug', () => {
  const legacy = ASSIGNMENTS.find(candidate => documentIsAssignmentPage(bookDocument(), candidate))
  assert.equal(legacy?.id, 'week0-homework')
})

test('a routed week1 page binds week1 even though week0 sorts first', () => {
  const found = assignmentForOpenedPage(ASSIGNMENTS, bookDocument(), 'homework/homework-calibration.html')
  assert.equal(found?.id, 'week1-homework')
})

test('a routed week0 page still binds week0', () => {
  const found = assignmentForOpenedPage(ASSIGNMENTS, bookDocument(), 'homework/homework-descriptive.html')
  assert.equal(found?.id, 'week0-homework')
})

test('a routed week3 page binds week3', () => {
  const found = assignmentForOpenedPage(ASSIGNMENTS, bookDocument(), 'homework/homework-bootstrap.html')
  assert.equal(found?.id, 'week3-homework')
})

test('a legacy book/-prefixed location still matches', () => {
  const found = assignmentForOpenedPage(ASSIGNMENTS, bookDocument(), 'book/homework/homework-calibration.html')
  assert.equal(found?.id, 'week1-homework')
  const frozen = [assignment('issued', '_book/homework/homework-calibration.html')]
  assert.equal(assignmentForOpenedPage(frozen, bookDocument(), 'book/homework/homework-calibration.html')?.id, 'issued')
  assert.equal(assignmentForOpenedPage(frozen, bookDocument(), 'other/homework/homework-calibration.html'), undefined)
})

test('a routed page no assignment claims binds nothing', () => {
  const found = assignmentForOpenedPage(ASSIGNMENTS, bookDocument(), 'homework/homework-setup.html')
  assert.equal(found, undefined)
})

test('without a routed page the whole-document scan is preserved', () => {
  const found = assignmentForOpenedPage(ASSIGNMENTS, bookDocument(), null)
  assert.equal(found?.id, 'week0-homework')
})

test('a chapter no assignment claims binds nothing either way', () => {
  const other: PagedDocument = { pages: [{ src: 'https://example.com/_book/chapters/other.html' }] }
  assert.equal(assignmentForOpenedPage(ASSIGNMENTS, other, 'chapters/other.html'), undefined)
  assert.equal(assignmentForOpenedPage(ASSIGNMENTS, other, null), undefined)
})
