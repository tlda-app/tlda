// Which sync room is which layer, and who may enter it.
//
// The room name is a fact both halves need: the client builds it to open the
// right layer, and the server parses it to decide access. One encoding, in one
// place — two regexes that agree today are two that disagree after a rename.

const STUDENT_ROOM_MARKER = '::student::'
// The rooms the old marking overlay kept per answer: an instructor's draft and
// the student's returned copy, named `<submission room>::problem::<id>::…`.
// Marking is a sticky in the marker's own layer now, and returned stickies land
// in the student's. The marks in those rooms were dropped rather than carried
// over, and their names are still refused to everyone, because the rules below
// would otherwise read them as a book's open common layer.
const DROPPED_MARKING_ROOM_MARKER = '::problem::'
// One page of a published site. Every page of a static course site is the same
// document, and the reader opens each page alone at the canvas origin, so a
// layer keyed by the document alone shows ink drawn on one page over every
// other page. The page part keeps a layer on the page it was drawn on.
const PAGE_ROOM_MARKER = '::page::'

/**
 * A page's own layers within a book's: `<book room>::page::<file>`.
 *
 * The file is written URL- and path-safe without encoding the whole room
 * name, so a room name stays what it was everywhere it travels: every
 * character outside [A-Za-z0-9._-] becomes `~` and its two hex digits (`/` is
 * `~2f`, `~` itself `~7e`), which is reversible and has no `/` for the
 * server's room-directory check to refuse.
 */
export function pageRoomId(bookRoomId, file) {
  const safe = String(file).replace(/[^A-Za-z0-9._-]/g, c => `~${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
  return `${bookRoomId}${PAGE_ROOM_MARKER}${safe}`
}

/** The book a room belongs to: its name without any page part. */
export function bookRoomOf(roomId) {
  const room = String(roomId)
  const at = room.indexOf(PAGE_ROOM_MARKER)
  return at < 0 ? room : room.slice(0, at)
}

/** A student's own layer over a book: a coordinate on a book you already named. */
export function studentOverlayRoomId(bookRoomId, studentId) {
  return `${bookRoomId}${STUDENT_ROOM_MARKER}${studentId}`
}

/**
 * Whose private layer this room is, or null if it is not one.
 *
 * `lastIndexOf`, not `indexOf`: a student id cannot contain the marker but a
 * book's own room name is not ours to constrain, so the last occurrence is the
 * one that separates the two.
 *
 * `bookRoomId` is the book, without a page part: what owns the room and which
 * course it belongs to are facts about the book, not the page.
 */
export function studentOverlayRoomOwner(roomId) {
  const at = String(roomId).lastIndexOf(STUDENT_ROOM_MARKER)
  if (at < 0) return null
  const studentId = roomId.slice(at + STUDENT_ROOM_MARKER.length)
  return studentId ? { bookRoomId: bookRoomOf(roomId.slice(0, at)), studentId } : null
}

/** Whether this room is one of the old marking overlay's, whose marks were dropped. */
export function isDroppedMarkingRoom(roomId) {
  return String(roomId).includes(DROPPED_MARKING_ROOM_MARKER)
}

/**
 * What a caller may do with the annotation thread on one answer.
 *
 * **Provisional, and due to be deleted rather than extended.** The general
 * answer is the unix file model Skip gave: a student's homework is owned by
 * them and grouped to the instructors of the course, and a mark on it inherits
 * that owner and group — so "anyone replies to anything" falls out of group
 * membership instead of being encoded as a case. `identity-resolve` is building
 * that carrier (owner = student id, group = `instructors:<courseId>`); measured
 * 2026-09-20, none of it exists yet — no owner/group field, no membership
 * check, and a submission carries an owner but no group.
 *
 * So this is the only live answer, and it is deliberately the narrowest one
 * that unblocks the feature: it hard-codes the single membership the real model
 * will derive. When the carrier lands, this function goes — do not grow a
 * second case into it in the meantime, because two answers to one question is
 * the thing the general model exists to stop.
 *
 * Separate from `classroomRoomAccess` below and deliberately not folded into
 * it: that function decides rooms, and a thread layer is a recording, not a
 * room. It is also what lets a returned sticky's recording be played by the
 * student it was returned to.
 *
 * Skip: *"its a thread anyone can reply to anything"*, and `bookLayers.ts` has
 * no access model at all — so within an answer there is nothing to arbitrate:
 * the two people the answer belongs to may both read every layer and add one.
 * "Anyone" is the answer's participants, which is what stops it meaning the
 * whole internet.
 *
 * What this replaces: these layers were reached through the recordings routes,
 * whose guard admitted only the operator. That encoded "only the instructor
 * authors and reads layers" — true when marking was one-way, false the moment
 * a student can reply, and it made the spec unbuildable rather than merely
 * inconvenient.
 *
 * Decided from the IDENTITY, not from the token. Skip: tokens carry identity,
 * and auth is granted to identities in the app — the unix model. So this takes
 * the resolved principal and never looks at a token level; what a caller may do
 * is a fact about who they are, and the token is only how they said so.
 *
 * Returns 'write' | 'deny'. There is no read-only case: being able to see a
 * layer and being able to answer it are the same right here.
 */
export function answerThreadAccess({ principal = null, submissionOwnerId = null }) {
  // Decided from the identity alone: a caller who resolves to a student is
  // that student, and no token can talk an identity-based rule out of that.
  if (principal?.role === 'instructor') return 'write'
  // Nobody, or an answer whose owner we could not resolve, gets nothing.
  if (!principal?.studentId || !submissionOwnerId) return 'deny'
  return principal.studentId === submissionOwnerId ? 'write' : 'deny'
}

/**
 * What a caller may do in a room.
 *
 * Decided from the IDENTITY, never from a token. Skip: tokens carry
 * identity, and auth is granted to identities in the app — the unix model.
 * So this takes the resolved principal (a student token resolving to a
 * student row, an instructor token to an instructor row, anything else
 * resolving to null) and a `isInstructorMember` predicate the caller answers
 * from the store. A shared secret has no members; membership is read off the
 * instructors table by the caller.
 *
 * Skip, on what needs gating at all: "we just need to make sure acces to student
 * jnfo is token gated." So the book and its common layer stay open to the world —
 * that is what makes a public course site possible, and a gate there would be
 * the defect rather than the caution. The only new refusal is on a student's
 * own layer.
 *
 *   nobody (no identity)       read  the book and its common layer;  denied a student's
 *   enrolled student identity  write the book and its common layer;  write their OWN
 *   instructor member          write everything
 *   anyone                     denied the old marking overlay's rooms, whose marks were dropped
 *
 * "A student's" is two rooms, not one: their private overlay, which the room
 * name says, and the room of the work they handed in, which it does not. The
 * caller resolves the second from the submissions record and passes it as
 * `submissionOwnerId` — measured on the live course box, the shared class read
 * token was accepted into another student's submission room while the same
 * token was already refused that submission's documents over HTTP.
 *
 * Returns 'write' | 'read' | 'deny'.
 */
export function classroomRoomAccess({
  roomId,
  principal = null,
  submissionOwnerId = null,
  isInstructorMember = false,
  everybodyGrant = false,
}) {
  // The old marking overlay's rooms hold marks that were dropped, not carried
  // over. Nobody reaches them, on any server: below, a name that is neither a
  // submission nor a private layer reads as a book's open common layer.
  if (isDroppedMarkingRoom(roomId)) return 'deny'

  // A SERVER WITH NO CLASS ON IT HAS NOTHING TO WITHHOLD.
  //
  // Skip, 2026-09-20: "testing is a dev server", "no auth, no nothing",
  // "classroom is a *published frontend*" — and, for the grant itself, "on
  // servers without classroom grant a group containing literally everybody rw
  // on everything". So this is not a bypass of the rules below; it is the
  // whole membership of a server that has no course on it.
  //
  // Why it has to sit here and not at a call site: on 2026-09-20 the decision
  // moved off `tokenLevel` onto the resolved principal, and a server with no
  // auth resolves nobody. Every branch below then read "no principal" as "a
  // stranger", so the owner of the machine got `read` on his own rooms and
  // every write was dropped in silence — no filter committed, no annotation
  // landed. The operator path already had this answer (`resolveIdentity`
  // returns OPERATOR when gating is off); the classroom path deliberately does
  // not go through `may()`, so it needed the same answer spelled out, and its
  // absence is what made the two paths disagree about the same caller.
  //
  // Withholding a private layer on a box with no auth protects nobody: anyone
  // who can reach it is already unauthenticated. The preview server is where
  // that behaviour is real, which is the reason it exists.
  if (everybodyGrant) return 'write'

  // What a caller may do is a fact about who they are: the principal's own
  // student id for a student, instructor membership for an instructor, nobody
  // for null.
  const callerStudentId = principal?.role === 'student' ? principal.studentId : null
  const instructorMember = principal?.role === 'instructor' && isInstructorMember === true
  if (instructorMember) {
    // Instructor membership writes every room of the course.
    return 'write'
  } else if (principal) {
    // A resolved non-member identity holds no grant of its own: the student
    // branches below decide what a student may do, and anything else is
    // nobody with a name. Fall through to the per-room rules.
  } else {
    // Nobody: the book and its common layer stay open, everything private is
    // refused by the branches below.
  }

  // Handed-in work. Theirs, exactly as their own layer is theirs; nobody with
  // no identity behind them gets nothing.
  if (submissionOwnerId) return callerStudentId && callerStudentId === submissionOwnerId ? 'write' : 'deny'

  const owner = studentOverlayRoomOwner(roomId)
  // Not a private layer: the book itself, or its common layer. Open to the
  // world, writable by an enrolled student.
  if (!owner) return callerStudentId ? 'write' : 'read'

  // A private layer is the holder's alone. A visitor with no identity has no
  // layer of their own and is refused rather than given a look at somebody's.
  if (callerStudentId && owner.studentId === callerStudentId) return 'write'
  return 'deny'
}
