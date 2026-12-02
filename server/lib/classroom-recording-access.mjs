import { bookRoomOf, studentOverlayRoomOwner } from '../../shared/classroom-rooms.mjs'
import { roomAccessFor } from './room-access.mjs'

/** Resolve only existing stored owners/assignments; an arbitrary room has no course. */
export function classroomRecordingCourse(store, documentKey, recording) {
  if (!store || typeof documentKey !== 'string' || !documentKey || /[/\\\0]/.test(documentKey)) return null
  const room = recording?.room || recording?.answer?.submissionRoomId
  const overlay = studentOverlayRoomOwner(room || '')
  if (room && bookRoomOf(overlay?.bookRoomId || room) !== `doc-${documentKey}`) return null
  const owner = overlay && (store.getStudent(overlay.studentId) || store.getInstructor(overlay.studentId))
  if (overlay && (!owner || !owner.active)) return null
  const submission = store.submissionDocumentOwner(documentKey)
  const courses = new Set(submission ? [submission.courseId] : [
    ...store.assignmentsForSolutionBearingDoc(documentKey), ...store.assignmentsForHandoutDoc(documentKey),
  ].map(row => row.courseId))
  if (owner) return !courses.size || courses.has(owner.courseId) ? owner.courseId : null
  return courses.size === 1 ? [...courses][0] : null
}

/** Standalone Classroom reuses stored membership and its existing room grants. */
export function classroomRecordingAccess({ store, principal, documentKey, recording, publication = false, write = false }) {
  const courseId = classroomRecordingCourse(store, documentKey, recording)
  if (!courseId) return false
  const instructor = store.isInstructorOf(principal, courseId)
  const student = principal?.role === 'student' && store.getStudent(principal.studentId)
  const enrolled = student?.active && student.courseId === courseId && principal.courseId === courseId
  if (!instructor && !enrolled) return false
  if (publication) {
    if (write) return instructor
    // Publication never bypasses an existing private-document entitlement.
    return store.documentAccess(documentKey, principal).allowed === true
  }
  const room = recording?.room || recording?.answer?.submissionRoomId
  const overlay = room && studentOverlayRoomOwner(room)
  const submission = store.submissionDocumentOwner(documentKey)
  // A raw lecture in a common/unowned room is not a student-visible interval.
  if (!overlay && !submission && !recording?.answer) return instructor
  if (!room) return instructor
  const access = roomAccessFor({ roomId: room, principal, classroomStore: store })
  return access === 'write' || (!write && access === 'read')
}
