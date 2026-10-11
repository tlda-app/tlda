import test from 'node:test'
import assert from 'node:assert/strict'
import {
  answerThreadAccess,
  classroomRoomAccess,
  studentOverlayRoomId,
  studentOverlayRoomOwner,
} from '../shared/classroom-rooms.mjs'

// Who may enter which sync room.
//
// Both directions are the deliverable. A rule that refuses everything passes
// every deny test and breaks the product — and from inside a deny suite that
// looks exactly like success. So each refusal below is paired with the
// legitimate case it must NOT catch.
//
// Skip: "we just need to make sure acces to student jnfo is token gated." The
// book and its common layer stay open to the shared read link.

const BOOK = 'doc-pic-book'
const ADA = studentOverlayRoomId(BOOK, 'ada')
const BO = studentOverlayRoomId(BOOK, 'bo')

test('the public link reads the book and its common layer', () => {
  assert.equal(classroomRoomAccess({ roomId: BOOK, principal: null }), 'read')
})

test("the public link is refused a student's layer", () => {
  assert.equal(classroomRoomAccess({ roomId: ADA, principal: null }), 'deny')
})

test('an enrolled student writes the common layer — it is common', () => {
  assert.equal(classroomRoomAccess({ roomId: BOOK, principal: { role: 'student', studentId: 'ada' } }), 'write')
})

test('an enrolled student writes their own layer', () => {
  assert.equal(classroomRoomAccess({ roomId: ADA, principal: { role: 'student', studentId: 'ada' } }), 'write')
})

test("a student is refused another student's layer, in both directions", () => {
  assert.equal(classroomRoomAccess({ roomId: BO, principal: { role: 'student', studentId: 'ada' } }), 'deny')
  assert.equal(classroomRoomAccess({ roomId: ADA, principal: { role: 'student', studentId: 'bo' } }), 'deny')
})

// Nobody reads the book and its common layer — that is what makes a public
// course site possible — and is refused a student's layer.
test('no credential is refused the book, and is refused a student layer', () => {
  assert.equal(classroomRoomAccess({ roomId: BOOK, principal: null }), 'read')
  assert.equal(classroomRoomAccess({ roomId: ADA, principal: null }), 'deny')
})

test('an instructor is unchanged', () => {
  assert.equal(classroomRoomAccess({ roomId: BOOK, principal: { role: 'instructor', instructorId: 'qtm285:prof' }, isInstructorMember: true }), 'write')
  assert.equal(classroomRoomAccess({ roomId: ADA, principal: { role: 'instructor', instructorId: 'qtm285:prof' }, isInstructorMember: true }), 'write')
})

test('a student id that is a prefix of another does not reach it', () => {
  // 'ada' must not open 'ada2'. String containment would; equality does not.
  assert.equal(classroomRoomAccess({ roomId: studentOverlayRoomId(BOOK, 'ada2'), principal: { role: 'student', studentId: 'ada' } }), 'deny')
})

test('a book whose own name contains the marker still resolves to its last segment', () => {
  const odd = studentOverlayRoomId('doc-weird::student::thing', 'ada')
  assert.deepEqual(studentOverlayRoomOwner(odd), { bookRoomId: 'doc-weird::student::thing', studentId: 'ada' })
  assert.equal(classroomRoomAccess({ roomId: odd, principal: { role: 'student', studentId: 'ada' } }), 'write')
})

test('an ordinary document room is not mistaken for a private layer', () => {
  assert.equal(studentOverlayRoomOwner('doc-anything'), null)
  assert.equal(classroomRoomAccess({ roomId: 'doc-anything', principal: null }), 'read')
})

// A submission's room is the other room that is one student's, and unlike the
// overlay the NAME does not say so — `doc-submission-<assignment>-<student>` is
// an ordinary document room to look at. Measured on the live course box: the
// shared class read token was accepted into another student's submission room
// while the same token was already refused that submission's documents over
// HTTP. The caller resolves the owner from the submissions record and passes it.

const SUBMISSION_ROOM = 'doc-submission-hw-minus-1-setup-qtm285:ada'

test("a submission's room is refused to the class read link and to a classmate", () => {
  assert.equal(classroomRoomAccess({ roomId: SUBMISSION_ROOM, principal: null, submissionOwnerId: 'qtm285:ada' }), 'deny')
  assert.equal(classroomRoomAccess({
    roomId: SUBMISSION_ROOM, principal: { role: 'student', studentId: 'qtm285:bo' }, submissionOwnerId: 'qtm285:ada',
  }), 'deny')
})

test('the student who handed it in keeps their submission room, and so does the instructor', () => {
  assert.equal(classroomRoomAccess({
    roomId: SUBMISSION_ROOM, principal: { role: 'student', studentId: 'qtm285:ada' }, submissionOwnerId: 'qtm285:ada',
  }), 'write')
  assert.equal(classroomRoomAccess({ roomId: SUBMISSION_ROOM, principal: { role: 'instructor', instructorId: 'qtm285:prof' }, isInstructorMember: true, submissionOwnerId: 'qtm285:ada' }), 'write')
})

test('nothing changes for a room that is not a submission', () => {
  // The caller passes null when the record says the room is not one, which is
  // every book and every common layer. This is the control that says the new
  // parameter cannot narrow anything it was not given.
  assert.equal(classroomRoomAccess({ roomId: BOOK, principal: null, submissionOwnerId: null }), 'read')
  assert.equal(classroomRoomAccess({ roomId: BOOK, principal: { role: 'student', studentId: 'ada' }, submissionOwnerId: null }), 'write')
  assert.equal(classroomRoomAccess({ roomId: ADA, principal: { role: 'student', studentId: 'ada' }, submissionOwnerId: null }), 'write')
})

// --- the old marking overlay's rooms ---
//
// Marking is a sticky in the marker's own layer now, and a returned sticky
// lands in the student's. The overlay's per-answer rooms — the instructor's
// draft and the student's returned copy — hold marks that were dropped rather
// than carried over. Their names would otherwise read as an open book layer, so
// they are refused to everyone, on every server.

const OLD_DRAFT = `${SUBMISSION_ROOM}::problem::ans-exr-die-histogram::grading-draft::`
const OLD_RETURNED = `${SUBMISSION_ROOM}::problem::ans-exr-die-histogram::grading-returned::`

test('the old marking rooms are refused to everyone', () => {
  for (const roomId of [OLD_DRAFT, OLD_RETURNED]) {
    assert.equal(classroomRoomAccess({ roomId, principal: null }), 'deny', `${roomId}: the class read link`)
    assert.equal(classroomRoomAccess({ roomId, principal: { role: 'student', studentId: 'qtm285:ada' }, submissionOwnerId: 'qtm285:ada' }), 'deny', `${roomId}: the student whose work it marked`)
    assert.equal(classroomRoomAccess({ roomId, principal: { role: 'student', studentId: 'qtm285:bo' } }), 'deny', `${roomId}: a classmate`)
    assert.equal(classroomRoomAccess({ roomId, principal: { role: 'instructor', instructorId: 'qtm285:prof' }, isInstructorMember: true }), 'deny', `${roomId}: an instructor`)
    assert.equal(classroomRoomAccess({ roomId, principal: null, everybodyGrant: true }), 'deny', `${roomId}: a box with no class`)
  }
})

test('refusing them does not narrow the submission room or the book', () => {
  // The control: a rule that matched too much would take the handed-in work
  // and the open book with it.
  assert.equal(classroomRoomAccess({
    roomId: SUBMISSION_ROOM, principal: { role: 'student', studentId: 'qtm285:ada' }, submissionOwnerId: 'qtm285:ada',
  }), 'write')
  assert.equal(classroomRoomAccess({ roomId: BOOK, principal: null }), 'read')
})

// --- an instructor's own layer ---
//
// Everyone with an identity has a Mine, keyed on their id; an instructor's is
// the same per-person room a student's is. Under today's rules the course's
// instructors may enter it, and students may not.

const PROF_MINE = studentOverlayRoomId(BOOK, 'qtm285:prof')

test("an instructor writes their own layer, and a student is refused it", () => {
  assert.equal(classroomRoomAccess({ roomId: PROF_MINE, principal: { role: 'instructor', instructorId: 'qtm285:prof' }, isInstructorMember: true }), 'write')
  assert.equal(classroomRoomAccess({ roomId: PROF_MINE, principal: { role: 'student', studentId: 'qtm285:ada' } }), 'deny')
  assert.equal(classroomRoomAccess({ roomId: PROF_MINE, principal: null }), 'deny')
})

// --- the annotation thread on an answer ---
//
// Paired the same way as the rooms above: every refusal sits next to the reply
// it must not refuse, because "anyone can reply to anything" is broken by a
// guard that is merely safe.

const OWNER = 'qtm285:ada'
const OTHER = 'qtm285:ben'

const instructor = { role: 'instructor' }
const student = (id) => ({ role: 'student', studentId: id })

test('both people the answer belongs to may add a layer to its thread', () => {
  assert.equal(
    answerThreadAccess({ principal: instructor, submissionOwnerId: OWNER }),
    'write',
    'the instructor marking it',
  )
  assert.equal(
    answerThreadAccess({ principal: student(OWNER), submissionOwnerId: OWNER }),
    'write',
    'the student replying to their own marked answer',
  )
})

test('a student may not reach another student\'s thread', () => {
  assert.equal(
    answerThreadAccess({ principal: student(OTHER), submissionOwnerId: OWNER }),
    'deny',
  )
})

test('nobody, and an unresolvable answer, get nothing', () => {
  assert.equal(answerThreadAccess({ principal: null, submissionOwnerId: OWNER }), 'deny',
    'a read link with no identity behind it')
  assert.equal(answerThreadAccess({ principal: student(OWNER) }), 'deny',
    'an unresolved owner is refused rather than matched against null')
})

test('the rule reads the identity, never the token', () => {
  // Skip: tokens carry identity; auth is granted to identities in the app.
  // A caller holding an rw token who resolves to a student is that student,
  // and an identity-based rule cannot be talked out of that by the token.
  assert.equal(
    answerThreadAccess({ principal: student(OTHER), tokenLevel: 'rw', submissionOwnerId: OWNER }),
    'deny',
  )
})

// A DEV SERVER HAS NO CLASSROOM.
//
// Skip, 2026-09-20: "testing is a dev server", "no auth, no nothing",
// "classroom is a *published frontend*", and the grant itself — "on servers
// without classroom grant a group containing literally everybody rw on
// everything".
//
// Both directions, because this is a GRANT and a grant that leaks is worse
// than the bug it fixes. The pair is the point: the same room, the same
// caller, opposite answers either side of the flag. A test that only asserts
// the grant would still pass if the flag were ignored and everything were
// open, which is precisely the failure mode worth catching.

test('a dev server with no auth writes every ordinary room', () => {
  // The defect, 2026-09-20: the decision moved onto the resolved principal,
  // a server with no auth resolves nobody, and the owner of the machine got
  // `read` on his own rooms. Every write was dropped in silence — no chat
  // filter committed, no annotation landed.
  assert.equal(classroomRoomAccess({ roomId: 'doc-book', principal: null }), 'read')
  assert.equal(
    classroomRoomAccess({ roomId: 'doc-book', principal: null, everybodyGrant: true }),
    'write',
  )
})

test('the grant reaches the rooms a stranger is otherwise refused', () => {
  // Not merely the open book: a dev server has no classroom, so there is
  // nobody for a private layer to belong to and nothing to withhold.
  const overlay = studentOverlayRoomId('doc-book', OWNER)
  assert.equal(classroomRoomAccess({ roomId: overlay, principal: null }), 'deny')
  assert.equal(
    classroomRoomAccess({ roomId: overlay, principal: null, everybodyGrant: true }),
    'write',
  )
})

test('the grant is off by default, so a real classroom still refuses', () => {
  // The control. If the parameter were ever defaulted to true, or the flag
  // dropped at a call site and read as truthy, every assertion in this file
  // above would still pass while the published frontend opened up. This is
  // the test that fails for that.
  const overlay = studentOverlayRoomId('doc-book', OTHER)
  assert.equal(classroomRoomAccess({ roomId: overlay, principal: { role: 'student', studentId: OWNER } }), 'deny')
  assert.equal(classroomRoomAccess({ roomId: 'doc-book', principal: null }), 'read')
})

// The grant is about whether there is a class here, and a box can have one
// without having a token gate. Deriving it from the gate is what handed every
// room on a gateless box to anyone who could reach it.
test('a class on the box means the rules decide, gate or no gate', () => {
  const withAClass = { roomId: 'doc-qtm285-book', principal: null, everybodyGrant: false }
  assert.equal(classroomRoomAccess(withAClass), 'read')
  assert.equal(classroomRoomAccess({ ...withAClass, roomId: studentOverlayRoomId('doc-qtm285-book', 'qtm285:ada') }), 'deny')
})

test('no class on the box means there is nobody to withhold from', () => {
  assert.equal(classroomRoomAccess({ roomId: 'doc-anything', principal: null, everybodyGrant: true }), 'write')
  assert.equal(classroomRoomAccess({ roomId: studentOverlayRoomId('doc-anything', 'qtm285:ada'), principal: null, everybodyGrant: true }), 'write')
})
