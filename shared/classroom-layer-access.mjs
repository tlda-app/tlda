// Which registered layers a viewer may read.
//
// The picker's permission half. `marking-v2` owns the registry (DE level,
// beside `wm-core`'s Layer — the compositor correctly knows nothing); this is
// the filter over it. Skip's spec: "the layers you have permission to read".
//
// Same mechanism as `classroomRoomAccess` in `classroom-rooms.mjs`, applied to
// a registry row rather than a room name: draft denies everyone but an
// instructor member INCLUDING the owner, returned admits the owner read-only.
// One rule twice, not a second authority beside it.
//
// A row describes one reader's view, not the object: `draftState` is `draft`
// in the instructor's registration and `returned` in the student's, because
// each binds a different room (`gradingDraftRoomId` vs
// `gradingReturnedRoomId`). Client-side per-reader registration is correct
// tonight; whoever moves this server-side will need one row per object plus
// membership at query time — this signature already splits record from
// principal for that move.

/**
 * One registry row: a layer that EXISTS, registered when it came into being.
 * The picker never generates rows — permission filters what is registered.
 *
 * @typedef {{ owner: string|null, group: string|null, offerable: boolean, draftState: 'open'|'draft'|'returned' }} LayerRecord
 * @typedef {{ role: 'student', studentId: string } | { role: 'instructor', instructorId?: string } | null} LayerPrincipal
 */

/**
 * What a caller may do with one registry row.
 *
 * Decided from the IDENTITY, never from a token level — the rule ignores
 * bearer levels the way `classroomRoomAccess` does. `isInstructorMember` is
 * answered by the caller from the store (`isInstructorOf`), because this
 * module has no store; same pattern as the sync gate.
 *
 * `common` never reaches here: it is the document editor's own layer, always
 * readable and writable by anyone who can see the book ("xommon means fucking
 * common"), preserved explicitly by the caller rather than derived.
 *
 * Returns 'read' | 'write' | 'deny'. Denied rows never reach the picker.
 *
 * @param {{ principal?: LayerPrincipal, isInstructorMember?: boolean, record?: LayerRecord|null }} input
 * @returns {'read'|'write'|'deny'}
 */
export function layerAccess({ principal = null, isInstructorMember = false, record = null }) {
  if (!record || record.offerable !== true) return 'deny'
  const callerStudentId = principal?.role === 'student' ? principal.studentId : null
  const instructorMember = principal?.role === 'instructor' && isInstructorMember === true

  // The instructor's unreturned marks: refused to everyone but an instructor
  // member, including the student whose work they hang off. Sits above the
  // owner branch deliberately — same ordering guard as `classroomRoomAccess`.
  // An instructor member writes the draft (that is where marking happens);
  // everyone else is denied, owner included.
  if (record.draftState === 'draft') return instructorMember ? 'write' : 'deny'

  // Returned marks admit exactly one reader, read-only.
  if (record.draftState === 'returned') {
    if (instructorMember) return 'read'
    return callerStudentId && record.owner && callerStudentId === record.owner ? 'read' : 'deny'
  }

  // Open work: the owner's, and the instructors' group.
  if (callerStudentId && record.owner && callerStudentId === record.owner) return 'write'
  if (instructorMember) return 'read'
  return 'deny'
}

/**
 * The registry rows this viewer may read, in registry order.
 *
 * The picker is a permission query: this is the whole list, not a static
 * guess filtered afterwards. `common` is prepended by the caller, never
 * derived — it is the editor's own layer, not a row.
 */
export function enumerateMayRead({ principal = null, isInstructorMember = false, registry = [] }) {
  return registry.filter(
    record => layerAccess({ principal, isInstructorMember, record }) !== 'deny',
  )
}
