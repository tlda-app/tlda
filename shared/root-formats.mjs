/**
 * root-formats.mjs -- what format a document root has, and which root format
 * owns a project's build: the parts of document-roots.mjs the browser also
 * needs. No Node imports, so the viewer can load it.
 */

// `lean` is a declared format only: a Lean file a person files as a document
// (an upload with no live source gets one) is declared with it. It is not in
// DOCUMENT_EXTENSION_FORMATS below, so a `.lean` file is never inferred to be
// a document -- the Lean companions beside a paper stay source, not documents.
export const DOCUMENT_FORMATS = new Set(['svg', 'png', 'html', 'diff', 'slides', 'markdown', 'qmd', 'pdf', 'lean'])

/**
 * Extensions that can BE a document. Everything else in the tree -- images,
 * `.sty`, `.bib`, `.cls` -- is only ever something a document points at.
 *
 * Kept as a map rather than a list because the format is the other half of what
 * a caller needs, and deriving it separately is how two places end up
 * disagreeing about what a `.qmd` is.
 */
export const DOCUMENT_EXTENSION_FORMATS = new Map([
  ['.tex', 'svg'],
  ['.md', 'markdown'],
  ['.markdown', 'markdown'],
  ['.qmd', 'qmd'],
  ['.html', 'html'],
  ['.htm', 'html'],
  // A PDF is a document in its own right, and it is the one entry here whose
  // document needs no toolchain to render -- poppler reads its pages, sizes and
  // word geometry straight out of the file. That is what makes a paper readable
  // on a machine with no TeX.
  //
  // It is NOT in SCANNABLE below: a PDF points at nothing, so it is always a
  // root and never an edge. Note the asymmetry with the source rules -- a `.pdf`
  // sitting beside a `.tex` is that paper's OUTPUT and must not become a
  // document, which `shared/source-manifest.mjs` and `server/lib/shadow-repo.mjs`
  // each decide by their own test. This map only says what a `.pdf` IS once
  // something has already decided it is a document root.
  ['.pdf', 'pdf'],
])

/** A path's extension, lowercased, as `path.extname` gives it: '' for none or a dotfile. */
export function extensionOf(file) {
  const base = String(file || '').split(/[\\/]/).pop()
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

/**
 * The format of a document, from the file itself.
 *
 * Exported so the one place that still *stores* a root does not have to invent
 * its own answer. The chat click-adopt path appended `format: 'markdown'`
 * literally, whatever was clicked, so a `.tex` adopted as a root was recorded as
 * markdown -- which then selected the markdown closure for it and lost its
 * figures by a second route.
 *
 * Null for a path that is not a document at all.
 */
export function formatForDocumentPath(file) {
  return DOCUMENT_EXTENSION_FORMATS.get(extensionOf(file)) || null
}

/** The order in which a declared root format owns a build (document-roots.mjs buildFormatOf). */
export const BUILD_OWNER_ORDER = ['qmd', 'html', 'slides', 'svg', 'markdown', 'pdf']

/**
 * The root format that owns a project's build, without normalizing its
 * declaration: a root with no usable format is skipped rather than refused, so
 * a reader never throws on a malformed record. A record with no roots declares
 * its main file's. Null when none is found.
 */
export function ownerFormatOfRoots(project) {
  const declared = Array.isArray(project?.documentRoots) && project.documentRoots.length
    ? project.documentRoots
    : project?.mainFile ? [project.mainFile] : []
  const formats = new Set(declared.map(root => {
    const path = typeof root === 'string' ? root : root?.path
    const format = typeof root === 'object' && root ? root.format : null
    return DOCUMENT_FORMATS.has(format) ? format : formatForDocumentPath(path)
  }).filter(Boolean))
  return BUILD_OWNER_ORDER.find(format => formats.has(format)) ?? null
}
