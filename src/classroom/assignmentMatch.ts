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

function bookPage(path: string): string {
  return path.replace(/^(?:static\/)?(?:_book|book)\//, '')
}

function isSolutionFor(page: PublishedAssignmentPage, assignment: BookPageHolder): boolean {
  if (!page || page.variant !== 'solutions' || !page.file || !page.source?.file || !assignment.bookPageFile) return false
  const recorded = bookPage(assignment.bookPageFile)
  if (bookPage(page.file) === recorded) return true
  if (!/\.html$/i.test(recorded)) return false
  const master = recorded.replace(/\.html$/i, '.qmd')
  const source = bookPage(page.source.file)
  // The same two declared source forms used by solutionsVariantFileFor.
  return source === master || source === master.replace(/\.qmd$/i, '.solutions.qmd')
}

/** Only an explicit, unique source/variant association supplies a file link. */
export function publishedSolutionForAssignment(
  pages: readonly PublishedAssignmentPage[] | null | undefined,
  assignment: BookPageHolder,
): PublishedAssignmentPage | null {
  const matches = pages?.filter(page => isSolutionFor(page, assignment)) ?? []
  if (matches.length !== 1) return null
  const matched = matches[0]
  // A file attributed to more than one source is not a unique relationship.
  return pages!.filter(page => page.file === matched.file).length === 1 ? matched : null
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
