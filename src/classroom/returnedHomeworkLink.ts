import { presentationPath } from '../presentationRoute'
import type { Assignment } from './api'
import { classroomPublicationLocation } from '../../shared/classroom-publication-route.mjs'

/** The assignment's real book page, where returned marking ink is rendered. */
export function returnedHomeworkHref(currentHref: string, assignment: Assignment, courseId: string, publicationBase?: string): string | null {
  if (!assignment.solutionsDocKey || !assignment.bookPageFile) return null

  const url = new URL(currentHref)
  const page = assignment.bookPageFile.replace(/^_book\//, '')
  if (publicationBase) {
    url.pathname = `${publicationBase}app.html`
    url.searchParams.set('location', classroomPublicationLocation(assignment.bookPageFile))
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

/** The same book page, retaining the student the instructor chose to mark. */
export function markingHomeworkHref(currentHref: string, assignment: Assignment, courseId: string, studentId: string, publicationBase?: string): string | null {
  const href = returnedHomeworkHref(currentHref, assignment, courseId, publicationBase)
  if (!href) return null
  const url = new URL(href, currentHref)
  url.searchParams.set('markingStudent', studentId)
  return `${url.pathname}${url.search}`
}
