import { isClassroomDocumentWorkspace } from './classroomDocumentWorkspace'

/**
 * Is this page the classroom?
 *
 * The classroom is not a different application — it is the same document on the
 * same canvas, carrying the chrome that belongs to a course rather than the
 * chrome that belongs to tlda's own workshop.
 *
 * `?course=` is the marker, and it is not a new one. The classroom entry URL
 * carries it from registration onward: `ClassroomRegistration` builds the
 * continue link by deleting `workspace` and keeping every other parameter, so a
 * student's course URL has it, and so does the link an instructor is given.
 * `BookViewer` already keys the teacher overlay on the same parameter.
 *
 * Deliberately NOT the enrolment token. An instructor reads the course with an
 * RW bearer token and never carries one, and gating on the token is the mistake
 * that once hid the teacher view entirely — see BookViewer's note on identity
 * following the credential rather than a query parameter.
 */
export function isClassroomSurface(): boolean {
  return !!new URLSearchParams(window.location.search).get('course')
}

/**
 * Classroom routes where the fleet onboarding guide must not run.
 *
 * The guide's whole subject is fleet layout and agent chat — "drag left on
 * the ship button", "in Agents, find the person you want" — and the classroom
 * has no agent chat, so there the prompts point at capabilities that do not
 * exist. Skip, 2026-09-28: gone or targeted to this use, and there is nothing
 * on this surface to target to.
 *
 * `?course=` alone does not name these routes. The standalone classroom
 * workspaces and the marking canvas mount a document editor without it — the
 * gradebook's "Open your work" link deletes `course`, TocTab's
 * returned-homework link never carries it, and the marking canvas carries
 * `markingCourse` instead — so the guide auto-starts there for every fresh
 * identity. This names all three shapes.
 */
export function shouldSuppressFleetGuide(search = window.location.search): boolean {
  const params = new URLSearchParams(search)
  if (params.get('course') || params.get('markingCourse')) return true
  return isClassroomDocumentWorkspace(search)
}

export function shouldResolveDocumentLayerIdentity(params: URLSearchParams): boolean {
  return Boolean(params.get('course') && !params.get('markingCourse'))
}
