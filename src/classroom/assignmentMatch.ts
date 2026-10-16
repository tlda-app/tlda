import { bookPage, isSolutionFor } from '../../shared/classroom-publication-page.mjs'
export { publishedSolutionForAssignment } from '../../shared/classroom-publication-page.mjs'

/**
 * Which assignment a marking surface binds, asked of the record.
 *
 * Structural types on purpose: this module answers from shapes alone and
 * carries no runtime imports, so the rule stays testable without the app.
 */

export interface BookPageHolder {
  bookPageFile?: string | null
}

export interface PagedDocument {
  pages: Array<{ src: string } & PublishedAssignmentPage>
}

/** The relationship already recorded by publication/build page-info. */
export interface PublishedAssignmentPage {
  file?: string
  variant?: string
  source?: { file?: string }
}

function pageEndsWithBookPage(src: string, page: string): boolean {
  try {
    return decodeURIComponent(new URL(src, 'http://tlda.local').pathname).endsWith(`/${bookPage(page)}`)
  } catch {
    return src.endsWith(`/${bookPage(page)}`)
  }
}

/**
 * Whether one of this document's pages is the assignment's book page.
 *
 * Comparing by suffix rather than by equality is deliberate: the record
 * stores the project-relative path and the page carries a URL, and the only
 * part that is the same string in both is the tail.
 */
export function documentIsAssignmentPage(document: PagedDocument, assignment: BookPageHolder): boolean {
  const page = assignment.bookPageFile
  if (!page) return false
  return document.pages.some(p => pageEndsWithBookPage(p.src, page))
}

/**
 * The assignment for the chapter actually open.
 *
 * A routed page (`/docs/<project>/app/<location>`) names one page: the
 * assignment is the one whose book page that is, or none when the opened
 * page is not homework. Scanning every page of a multi-page book document
 * instead binds whichever assignment sorts first — measured with week0's
 * problems fetched on week1's chapter — so the whole-document scan survives
 * only where nothing is routed, a plain project view.
 */
export function assignmentForOpenedPage<T extends BookPageHolder>(
  assignments: T[],
  document: PagedDocument,
  location: string | null,
  filesMode = false,
): T | undefined {
  if (filesMode) {
    if (!location) return undefined
    const opened = document.pages.filter(page => page.file === location)
    if (opened.length !== 1) return undefined
    const matches = assignments.filter(candidate => isSolutionFor(opened[0], candidate)
      || (!!candidate.bookPageFile && bookPage(location) === bookPage(candidate.bookPageFile)))
    return matches.length === 1 ? matches[0] : undefined
  }
  if (location) {
    const stripped = bookPage(location)
    const direct = assignments.filter(candidate =>
      !!candidate.bookPageFile && stripped === bookPage(candidate.bookPageFile))
    return direct.length === 1 ? direct[0] : undefined
  }
  return assignments.find(candidate => documentIsAssignmentPage(document, candidate))
}
