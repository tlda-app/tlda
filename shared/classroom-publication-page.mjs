/** @typedef {{ file?: string, variant?: string, source?: { file?: string } }} PublishedAssignmentPage */
/** @typedef {{ bookPageFile?: string | null }} BookPageHolder */

/** @param {string} path */
export function bookPage(path) {
  return path.replace(/^(?:static\/)?(?:_book|book)\//, '')
}

/** @param {PublishedAssignmentPage} page @param {BookPageHolder} assignment */
export function isSolutionFor(page, assignment) {
  if (!page || page.variant !== 'solutions' || !page.file || !page.source?.file || !assignment.bookPageFile) return false
  const recorded = bookPage(assignment.bookPageFile)
  if (bookPage(page.file) === recorded) return true
  if (!/\.html$/i.test(recorded)) return false
  const master = recorded.replace(/\.html$/i, '.qmd')
  const source = bookPage(page.source.file)
  // The same two declared source forms used by solutionsVariantFileFor.
  return source === master || source === master.replace(/\.qmd$/i, '.solutions.qmd')
}

/**
 * Only an explicit, unique source/variant association supplies a file link.
 * @param {readonly PublishedAssignmentPage[] | null | undefined} pages
 * @param {BookPageHolder} assignment
 * @returns {PublishedAssignmentPage | null}
 */
export function publishedSolutionForAssignment(pages, assignment) {
  const matches = pages?.filter(page => isSolutionFor(page, assignment)) ?? []
  if (matches.length !== 1) return null
  const matched = matches[0]
  // A file attributed to more than one source is not a unique relationship.
  return pages.filter(page => page.file === matched.file).length === 1 ? matched : null
}
