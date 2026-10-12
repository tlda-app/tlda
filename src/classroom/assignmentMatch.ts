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
  pages: Array<{ src: string }>
}

function bookPage(path: string): string {
  return path.replace(/^(?:static\/)?(?:_book|book)\//, '')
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
): T | undefined {
  if (location) {
    const stripped = bookPage(location)
    return assignments.find(candidate =>
      !!candidate.bookPageFile && stripped === bookPage(candidate.bookPageFile))
  }
  return assignments.find(candidate => documentIsAssignmentPage(document, candidate))
}
