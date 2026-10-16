import { presentationPath } from '../presentationRoute'
import type { Assignment } from './api'
import { publishedSolutionForAssignment, type PublishedAssignmentPage } from './assignmentMatch'

/** The assignment's real book page, where returned marking ink is rendered. */
export function returnedHomeworkHref(currentHref: string, assignment: Assignment, courseId: string, publicationBase?: string, publicationPages?: readonly PublishedAssignmentPage[] | null): string | null {
  if (!assignment.solutionsDocKey || !assignment.bookPageFile) return null

  const url = new URL(currentHref)
  const page = assignment.bookPageFile.replace(/^_book\//, '')
  if (publicationBase) {
    const solution = publishedSolutionForAssignment(publicationPages, assignment)
    if (!solution?.file) return null
    url.pathname = `${publicationBase}app.html`
    url.searchParams.set('location', solution.file)
  } else {
    url.pathname = presentationPath('app', assignment.solutionsDocKey, page, 'docs')
  }
  url.searchParams.delete('project')
  url.searchParams.delete('workspace')
  url.searchParams.delete('assignment')
  url.searchParams.delete('student')
  url.searchParams.set('course', courseId)
  url.hash = ''
  return `${url.pathname}${url.search}`
}

/**
 * The same book page, opened to mark it.
 *
 * The page is the homework, not a student: Skip, 2026-10-14, "THERE IS
 * SUPPOSED TO BE A URL FOR A SINGLE HW WHERE I HAVE THE ABILITY TO MARK".
 * Which student is chosen on the page, exercise by exercise, from the list on
 * each solution callout. `marking` says what he opened the page for, so the
 * lecture recorder that comes up on for an instructor in class stays off
 * (`recordsByDefault`).
 */
export function markingHomeworkHref(currentHref: string, assignment: Assignment, courseId: string, publicationBase?: string, publicationPages?: readonly PublishedAssignmentPage[] | null): string | null {
  const href = returnedHomeworkHref(currentHref, assignment, courseId, publicationBase, publicationPages)
  if (!href) return null
  const url = new URL(href, currentHref)
  url.searchParams.set('marking', '1')
  return `${url.pathname}${url.search}`
}
