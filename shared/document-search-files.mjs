/**
 * Which files of a project are searchable documents.
 *
 * One definition, read by the current-source document search
 * (`project-files-store.worker.mjs`) and by the historical document index
 * (`server/lib/doc-history-index.mjs`), so a file that is searchable now is
 * the same file that is searchable in a past version.
 */
export const DOCUMENT_SEARCH_EXTENSIONS = new Set(['.tex', '.bib', '.sty', '.cls', '.md', '.qmd', '.html', '.txt'])

// Build output and caches beside the documents are not documents.
export const DOCUMENT_SEARCH_SKIP_DIR = /^(?:\.|_freeze$|_output$|_book$|_site$|_extensions$|site_libs$|node_modules$)|_(?:files|cache)$/

export const MAX_DOCUMENT_SEARCH_FILE_BYTES = 2_000_000

export function documentSearchExt(file) {
  const match = String(file || '').match(/(\.[^./]+)$/)
  return match ? match[1].toLowerCase() : ''
}

/** A project-relative path, `/`-separated: is it a searchable document? */
export function isDocumentSearchPath(rel) {
  const parts = String(rel || '').split('/').filter(Boolean)
  if (!parts.length) return false
  if (parts.slice(0, -1).some(dir => DOCUMENT_SEARCH_SKIP_DIR.test(dir))) return false
  return DOCUMENT_SEARCH_EXTENSIONS.has(documentSearchExt(parts[parts.length - 1]))
}
