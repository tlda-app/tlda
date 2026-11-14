import { isSolutionFor } from '../../shared/classroom-publication-page.mjs'
import type { Assignment, ClassroomIdentity, Submission } from './api'
import type { ClassroomPage } from './ClassroomApp'

export function receivedPage(submission: Submission): ClassroomPage | null {
  return submission.pagePath ? { documentKey: submission.contentRef, file: submission.pagePath, width: 1041, height: 1000 } : null
}

/**
 * A student reading the posted solution of a homework they handed in sees their
 * own handed-in page beside it. Skip, 26 June: "once you've submitted an
 * assignment the solution becomes accessible to you and you can see it
 * side-by-side yours." The pairing is Classroom's; the writing app stays one page.
 */
export function handedInBeside(page: ClassroomPage | null, role: ClassroomIdentity['role'] | undefined, assignment: Assignment | undefined, submission: Submission | null): ClassroomPage | null {
  if (!page || role !== 'student' || !assignment || !submission || submission.assignmentId !== assignment.id) return null
  if (!isSolutionFor({ file: page.file, variant: page.variant, source: page.source }, assignment)) return null
  const mine = receivedPage(submission)
  return mine && /\.html?$/i.test(mine.file) ? mine : null
}
