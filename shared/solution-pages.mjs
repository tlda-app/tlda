// What makes a rendered page a solution page, and the guard that keeps
// solutions out of a homework handout. One copy, read by the build, the
// publication staging and the server's gates, so the three cannot disagree.

/** A rendered solutions file by name: `<stem>-solutions.html` or `<stem>.solutions.html`. */
export const SOLUTION_FILE = /(?:-|\.)solutions\.html?$/i

/**
 * A solution block as the course's solution filter renders it: an element
 * whose class names it. The class attribute, not the bare word, because the
 * injected reader bridge names `callout-solution` as a selector string, and
 * the course's own publish guard matches the same way.
 */
const SOLUTION_MARKER = /\bclass=["'][^"']*\b(?:callout-solution|solution-header)\b/i

/**
 * A student handout page: `homework/<stem>.html` or `exams/<stem>.html`, under
 * any publication prefix (`app/`, `static/`, `book/`, `_book/`), and not its
 * solutions file.
 *
 * The marker check applies to these pages only. A book chapter renders its
 * solutions on purpose (Skip, chat#10462735: "chapters, the solutions are
 * right there"), so the same markup in a chapter is not a leak; and the
 * homework setup tutorial shows a sample solution block, so it is exempt as
 * the course's own publication rules exempt it.
 */
export function isHomeworkHandoutPage(file) {
  const path = String(file || '').replace(/\\/g, '/')
  return /(?:^|\/)(?:homework|exams)\/[^/]+\.html?$/i.test(path)
    && !SOLUTION_FILE.test(path)
    && !/(?:^|\/)homework\/homework-setup\.html?$/i.test(path)
}

/** Does this HTML carry a rendered solution block? */
export function hasSolutionMarkup(html) {
  return SOLUTION_MARKER.test(String(html || ''))
}

/** Refuse a homework handout's HTML that carries a solution block. */
export function assertNoSolutionLeak(html, label) {
  if (hasSolutionMarkup(html)) {
    throw new Error(`${label}: the homework handout contains a solution block (callout-solution / solution-header); refusing to build or publish it`)
  }
}

/**
 * Is this page a solution page? By its declared variant or source, by its
 * filename, or — for a homework handout, given its HTML — by solution markup a
 * handout must never carry. Any one is enough: a page missing from
 * `page-info.json`, or an old render under `history/`, still answers by name.
 */
export function isSolutionPage({ file, page = null, html = null }) {
  if (page?.variant === 'solutions') return true
  if (/\.solutions\.qmd$/i.test(String(page?.source?.file || ''))) return true
  if (SOLUTION_FILE.test(String(file || ''))) return true
  return html !== null && isHomeworkHandoutPage(file) && hasSolutionMarkup(html)
}

/**
 * Does a solution gate fail closed for this request? On a classroom server
 * (one with any course) and for any student token, an unregistered solution
 * page is refused rather than served. An authoring server with no course and
 * no student reader keeps serving its author.
 */
export function solutionGateFailsClosed({ store, principal }) {
  return principal?.role === 'student' || Boolean(store?.hasAnyCourse?.())
}

/**
 * May this reader see a solution page no assignment claims? Only an active
 * instructor of a course on this server.
 */
export function mayReadUnregisteredSolutions({ store, principal }) {
  return principal?.role === 'instructor' && Boolean(store?.isInstructorOf?.(principal, principal.courseId))
}
