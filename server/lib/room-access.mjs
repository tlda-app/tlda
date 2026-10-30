// What a caller may do in a sync room, worked out from the stores.
//
// `classroomRoomAccess` (shared/classroom-rooms.mjs) is the rule; this gathers
// what it needs — whose submission the room is, whether the caller is an
// instructor of that course, whether this box has a class to withhold from at
// all. Live sync asks it before admitting a socket, and so does anything else
// that lives in a room: a sticky's recording is in the layer it was written
// in, and is as visible as that layer.

import { classroomRoomAccess, studentOverlayRoomOwner } from '../../shared/classroom-rooms.mjs'
import { isTokenGatingEnabled } from './auth.mjs'

/**
 * 'write' | 'read' | 'deny' for `principal` in `roomId`, a decoded room name.
 * `classroomStore` may be absent (a box with no classroom), in which case the
 * room's owner and the caller's membership are unknown.
 */
export function roomAccessFor({ roomId, principal = null, classroomStore = null }) {
  const room = String(roomId)
  const submission = classroomStore
    ? (classroomStore.submissionDocumentOwner(room)
      || classroomStore.submissionDocumentOwner(room.replace(/^doc-/, '')))
    : null
  const overlay = studentOverlayRoomOwner(room)
  const overlayOwner = overlay && classroomStore
    ? classroomStore.getStudent(overlay.studentId) || classroomStore.getInstructor(overlay.studentId)
    : null
  const privateCourse = submission?.courseId || overlayOwner?.courseId
  return classroomRoomAccess({
    roomId: room,
    principal,
    submissionOwnerId: submission?.studentId ?? null,
    isInstructorMember: privateCourse
      ? classroomStore.isInstructorOf(principal, privateCourse)
      : overlay ? false
      : principal?.role === 'instructor' && principal.courseId
        ? !!classroomStore?.isInstructorOf(principal, principal.courseId)
        : false,
    // WHAT "NOBODY CAN BE TOLD APART HERE" MEANS, and it is the gate rather
    // than the class -- tried the other way on 2026-09-21 and reverted the
    // same hour.
    //
    // Skip's sentence is "on servers without classroom grant a group
    // containing literally everybody rw on everything", so `!hasAnyCourse()`
    // reads like the faithful predicate. It is not, because two boxes give
    // the same answer to both facts and want opposite grants: a dev box is
    // (gate off, courses present) and MUST grant -- gate-off there means
    // nobody can be identified and whoever reaches it owns it, and deriving
    // this from the class made every ordinary room read-only for its owner,
    // writes dropped in silence. A funnelled preview store is also (gate off,
    // courses present) and must NOT.
    //
    // Neither `&&` nor `||` separates them. The real answer is a deployment
    // saying what its gate-off means, which is config rather than a
    // derivation; `classroomStore.hasAnyCourse()` exists for that and has no
    // caller until it lands.
    everybodyGrant: !isTokenGatingEnabled(),
  })
}
