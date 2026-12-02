import test from 'node:test'
import assert from 'node:assert/strict'
import {
  bookRoomOf,
  classroomRoomAccess,
  pageRoomId,
  studentOverlayRoomId,
  studentOverlayRoomOwner,
} from '../shared/classroom-rooms.mjs'
import { classroomRecordingCourse } from '../server/lib/classroom-recording-access.mjs'

// Every page of a published course site is one document, and the Classroom
// reader opens each page alone at the canvas origin. A layer keyed by the
// document alone therefore showed a stroke drawn on one deck over every other
// deck. Layers on such a page are keyed by the page as well.

const BOOK = 'doc-qtm285-book'
const DECK = 'static/book/decks/validity-dec01.html'
const OTHER = 'static/book/decks/nsw-identification-nov03.html'

test('two pages of one book get different layer rooms, for the same reader', () => {
  assert.notEqual(studentOverlayRoomId(pageRoomId(BOOK, DECK), 'ada'), studentOverlayRoomId(pageRoomId(BOOK, OTHER), 'ada'))
  assert.notEqual(pageRoomId(BOOK, DECK), pageRoomId(BOOK, OTHER))
})

test('a page room name carries no slash and no percent sign', () => {
  const room = studentOverlayRoomId(pageRoomId(BOOK, DECK), 'qtm285:ada')
  assert.doesNotMatch(room, /[/\\%\0]/)
})

test('the page part is reversible: files that differ only in unsafe characters stay apart', () => {
  // `/` and `~` are both written as `~` plus hex, so neither can impersonate the other.
  assert.notEqual(pageRoomId(BOOK, 'a/20f.html'), pageRoomId(BOOK, 'a 0f.html'))
  assert.notEqual(pageRoomId(BOOK, 'a~2f.html'), pageRoomId(BOOK, 'a/.html'))
})

test('a page room belongs to its book, and its owner is read the same as before', () => {
  const room = studentOverlayRoomId(pageRoomId(BOOK, DECK), 'ada')
  assert.deepEqual(studentOverlayRoomOwner(room), { bookRoomId: BOOK, studentId: 'ada' })
  assert.equal(bookRoomOf(pageRoomId(BOOK, DECK)), BOOK)
  assert.equal(bookRoomOf(BOOK), BOOK)
  // A book-wide room still parses exactly as it did.
  assert.deepEqual(studentOverlayRoomOwner(studentOverlayRoomId(BOOK, 'ada')), { bookRoomId: BOOK, studentId: 'ada' })
})

test("access to a page's layers is the book's: open common layer, private own layer", () => {
  const common = pageRoomId(BOOK, DECK)
  const ada = studentOverlayRoomId(common, 'ada')
  assert.equal(classroomRoomAccess({ roomId: common, principal: null }), 'read')
  assert.equal(classroomRoomAccess({ roomId: common, principal: { role: 'student', studentId: 'ada' } }), 'write')
  assert.equal(classroomRoomAccess({ roomId: ada, principal: { role: 'student', studentId: 'ada' } }), 'write')
  assert.equal(classroomRoomAccess({ roomId: ada, principal: { role: 'student', studentId: 'bo' } }), 'deny')
  assert.equal(classroomRoomAccess({ roomId: ada, principal: null }), 'deny')
})

test("a recording made on a page's layer resolves to the book's course", () => {
  const student = { id: 'ada', courseId: 'qtm285', active: 1 }
  const store = {
    getStudent: id => (id === 'ada' ? student : null),
    getInstructor: () => null,
    submissionDocumentOwner: () => null,
    assignmentsForSolutionBearingDoc: () => [],
    assignmentsForHandoutDoc: () => [],
  }
  const room = studentOverlayRoomId(pageRoomId(BOOK, DECK), 'ada')
  assert.equal(classroomRecordingCourse(store, 'qtm285-book', { room }), 'qtm285')
  assert.equal(classroomRecordingCourse(store, 'qtm285-book', { room: pageRoomId(BOOK, DECK) }), null, 'a common room with no course on record has none')
  assert.equal(classroomRecordingCourse(store, 'other-book', { room }), null, 'a page room names only its own book')
})
