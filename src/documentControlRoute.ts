import { isClassroomSurface } from './classroom/classroomSurface'
import { PAGES_FROM } from './activeConfig'
import { presentationRoute } from './presentationRoute'

// The classroom carries the chrome that belongs to a course, and not tlda's own
// workshop chrome: no fleet controls and no versioning controls. Same document,
// same canvas — a course is a way of reading it, so everything else is the same.
// Module-level for the same reason IS_PHONE is: the components callback is
// memoized, and the marker is a page fact that does not change without a load.
export const IS_CLASSROOM = isClassroomSurface()
export const IS_APP_DOCUMENT_ROUTE = presentationRoute(window.location.pathname, window.location.search)?.mode === 'app'
// Classroom-only chrome stays classroom-keyed. A testing/dev `/app` route keeps
// the workshop chrome (Fleet + version stamp); it never mounts the classroom
// playback/docview substitutes. A published or previewed copy is a class
// surface by nature — there is no workshop use of one — so files mode mounts
// the classroom controls whatever the URL carries. Skip, 2026-09-21: the fleet
// layout selector and fleet onboarding toasts on the class surface "will
// confuse my students"; gating on `?course=` alone lets any bookmark, bare URL
// or mode switch defeat it.
export const USES_DOCUMENT_ROUTE_CONTROLS = IS_CLASSROOM || PAGES_FROM === 'files'
