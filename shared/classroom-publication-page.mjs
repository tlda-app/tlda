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

/**
 * Whether a page-info response means "nothing is published" rather than a
 * failure.
 *
 * A store with no publication answers two ways: 404, or -- where an unmatched
 * path still falls back to the app shell -- 200 with `text/html`. The second
 * is why an instructor was shown
 * `Unexpected token '<', "<!doctype "... is not valid JSON` in the slot where
 * "No unique published solution is recorded for this assignment." belongs:
 * the fetch succeeded, the ok check passed, and the shell went to
 * response.json(). Measured on the preview store, 2026-10-25:
 * GET /page-info.json -> 200 text/html.
 *
 * A genuine failure -- 500, a gateway error -- is NOT absence and must still
 * be reported, so this answers only for 404 and for a non-JSON success.
 *
 * @param {number} status @param {string | null | undefined} contentType
 */
export function isAbsentPublication(status, contentType) {
  if (status === 404) return true
  if (status < 200 || status >= 300) return false
  return (contentType || '').split(';')[0].trim().toLowerCase() !== 'application/json'
}
