import { ownerFormatOfRoots } from './root-formats.mjs'

export const SOURCE_EXTENSIONS = new Set([
  '.tex', '.bib', '.sty', '.cls', '.bst', '.def',
  '.svg', '.png', '.jpg', '.jpeg', '.eps',
  '.tikz', '.pgf', '.dtx', '.ins', '.fd',
])

export const MARKDOWN_DEPENDENCY_EXTENSIONS = new Set([
  '.md', '.markdown',
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf',
  '.css', '.js', '.json', '.csv', '.txt',
  '.mp4', '.webm', '.mp3', '.wav',
  '.vsix',
  // Targets of RECOGNISED_READ_FUNCTIONS (markdown-deps.mjs): source() reads
  // .r, readRDS/load read .rds/.rda/.RData, read.table and friends read
  // .dat/.tab/.tsv. Without them the walk extracts the read and then drops
  // the file, so a data edit never intersects any closure.
  '.r', '.rds', '.rda', '.rdata', '.dat', '.tab', '.tsv',
])

export const TEXT_EXTENSIONS = new Set([
  '.tex', '.bib', '.sty', '.cls', '.bst', '.def', '.bbl',
  '.tikz', '.pgf', '.dtx', '.ins', '.fd',
  '.md',
])

export const IGNORED_SOURCE_DIRS = new Set(['node_modules', '_site', '.git'])

export const BUILD_JUNK_SUFFIXES = [
  '.aux', '.log', '.out', '.synctex', '.synctex.gz', '.fls', '.fdb', '.fdb_latexmk',
  '.bbl', '.blg', '.bcf', '.run.xml', '.toc', '.lof', '.lot',
  '.nav', '.snm', '.vrb', '.dvi', '.pdf', '.fmt',
]

const DECLARED_MANIFEST_JUNK_SUFFIXES = BUILD_JUNK_SUFFIXES.filter(suffix => !['.pdf', '.bbl'].includes(suffix))

function normalizePath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/^\.\/+/, '')
}

// macOS writes `._name` (AppleDouble) and `.DS_Store` beside files it copies to a
// non-HFS volume or archive. They are never authored source, and they can vanish
// between a directory listing and the read that follows.
export function isOsMetadataPath(path) {
  const base = normalizePath(path).split('/').pop() || ''
  return base === '.DS_Store' || base.startsWith('._')
}

function isLocalToolMetadata(path) {
  return normalizePath(path) === '.mcp.json' || isOsMetadataPath(path)
}

function extname(path) {
  const name = normalizePath(path).split('/').pop() || ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot) : ''
}

export function isIgnoredSourceDir(name) {
  return IGNORED_SOURCE_DIRS.has(name)
}

export function isBuildJunkPath(path) {
  const rel = normalizePath(path).toLowerCase()
  return BUILD_JUNK_SUFFIXES.some(suffix => rel.endsWith(suffix) || rel.includes('_fmt.'))
}

// Source-history policy: generated caches and compiler output are rebuilt, not
// versioned. These are the named generated classes, not every underscore name.
export function isGeneratedSourceHistoryPath(file, sourcePaths, documentRoots = new Set()) {
  const rel = normalizePath(file)
  const parts = rel.split('/')
  const dirs = parts.slice(0, -1)
  if (documentRoots.has(rel) || parts.at(-1) === '_quarto.yml'
    || dirs.includes('_extensions') || dirs.includes('_projects')) return false
  if (dirs.some(dir => ['_book', '_site', '_freeze', '_output', '.quarto'].includes(dir)
    || dir.endsWith('_files') || dir.endsWith('_cache'))) return true
  if (/\.html$/i.test(rel)) {
    const stem = rel.replace(/\.html$/i, '')
    if (['.qmd', '.md', '.ipynb'].some(ext => sourcePaths.has(`${stem}${ext}`))) return true
  }
  if (/\.pdf$/i.test(rel) && sourcePaths.has(rel.replace(/\.pdf$/i, '.qmd'))) return true
  for (const suffix of ['.pdf', '.aux', '.log', '.out', '.toc', '.bbl', '.blg', '.bcf', '.run.xml', '.lof', '.lot', '.dvi', '.fls', '.fdb_latexmk', '.synctex.gz', '.nav', '.snm', '.vrb']) {
    if (rel.endsWith(suffix) && sourcePaths.has(`${rel.slice(0, -suffix.length)}.tex`)) return true
  }
  return false
}

/**
 * Is this path something a local `quarto render` produced?
 *
 * Only qmd asks. html and slides push a tree that IS a render, so for them
 * these same paths are the document. qmd pushes the input and the server
 * renders, which makes a local render's output a duplicate of what the build
 * is about to write — and `_cache/` is worse than a duplicate, because the
 * build copies the pushed tree and renders inside it, so a stale local knitr
 * cache would be reused server-side and produce output the source does not
 * say.
 *
 * Measured on a three-slide scratch deck with one R chunk: 73 files and 7.4MB
 * pushed, for 300 bytes of source, every time the author ran `make`.
 */
export function isQuartoRenderOutput(path, mainFile = '') {
  const rel = normalizePath(path)
  const segments = rel.split('/')
  const dirs = segments.slice(0, -1)
  // `_freeze` is deliberately NOT here. It is the one of these Quarto writes as
  // INPUT to the next render: entries are keyed by a hash of the source, so a
  // stale one is invalidated rather than reused, which is the argument above
  // that `_cache` cannot make. Withholding it does not save a render, it forces
  // one — the server re-executes every chunk from cold.
  if (dirs.some(d => d === '.quarto' || d === '_site' || d === '_book' || d.startsWith('_book-'))) return true
  if (dirs.some(d => d.endsWith('_files') || d.endsWith('_cache'))) return true
  // The rendered sibling of the main file — `talk.qmd` renders to `talk.html`.
  if (!/\.qmd$/i.test(normalizePath(mainFile))) return false
  const rendered = normalizePath(mainFile).replace(/\.qmd$/i, '.html')
  return !!rendered && rel === rendered
}

/**
 * Paths referenced in chat, project-relative.
 *
 * A file is a member of a project because something refers to it, not because
 * of where it sits or what it is called. Two things seed that: the main file,
 * and anything referenced in chat. `mainFile` above is the first seed; this is
 * the second.
 *
 * The server records the reference when a chat chip is opened as a column, but
 * it records the path on the AUTHOR'S machine, because that is what the chip
 * carried. It cannot turn that into a project coordinate: project-store strips
 * `sourceDir` from every shared project on purpose, so the server does not know
 * where the author keeps the tree. The client does. So the relativizing happens
 * there and arrives here already project-relative.
 */
function referencedRootSet(roots) {
  const values = roots instanceof Set ? [...roots] : roots
  if (!Array.isArray(values)) return new Set()
  return new Set(values.filter(p => typeof p === 'string' && p).map(normalizePath))
}

/**
 * Chat references as project coordinates, given the paths the project already
 * speaks in.
 *
 * The referenced paths may be absolute paths on the author's machine. The
 * caller supplies paths already known to belong to the project, so this is a
 * tail-match lookup rather than a path guess.
 */
export function referencedRootsFromPaths(referenced, known) {
  const candidates = [...new Set([...(known || [])])]
    .filter(p => typeof p === 'string' && p)
    .map(p => p.replace(/\\/g, '/'))
  const roots = new Set()
  for (const abs of referenced || []) {
    if (typeof abs !== 'string' || !abs) continue
    const normalized = abs.replace(/\\/g, '/')
    for (const rel of candidates) {
      if (normalized === rel || normalized.endsWith(`/${rel}`)) roots.add(rel)
    }
  }
  return [...roots]
}

// A declared document root is the strongest statement of membership a project
// has — stronger than a chat reference, which is the other seed below. It was
// nonetheless the one seed this function never read: `documentRoots` appeared
// nowhere in this file, so a Markdown root declared on a LaTeX project failed
// the extension test in isSourceFilePath, was never pushed, and produced a
// document that existed in the project record and nowhere on the server. It
// folds into the same set the chat reference uses rather than getting a branch
// of its own, because "something declared this file part of the project" is one
// fact with two sources.
function declaredRootPaths(project) {
  const roots = project?.documentRoots
  if (!Array.isArray(roots)) return []
  return roots.map(root => (typeof root === 'string' ? root : root?.path)).filter(Boolean)
}

export function sourceManifestContext(project = {}) {
  const referenced = project?.referencedRoots instanceof Set
    ? [...project.referencedRoots]
    : Array.isArray(project?.referencedRoots) ? project.referencedRoots : []
  // An explicit context names its format and document; a project record has
  // neither, and its roots say both: the format their build is owned by, and
  // that format's first root.
  const format = project?.format || ownerFormatOfRoots(project) || 'svg'
  const ownRoot = project?.mainFile || (Array.isArray(project?.documentRoots) ? project.documentRoots : [])
    .find(root => typeof root === 'object' && root?.format === format)?.path || ''
  return {
    format,
    mainFile: normalizePath(ownRoot),
    referencedRoots: referencedRootSet([...referenced, ...declaredRootPaths(project)]),
  }
}

export function isSourceFilePath(path, context = {}) {
  const rel = normalizePath(path)
  if (!rel) return false
  if (isLocalToolMetadata(rel)) return false
  const ctx = sourceManifestContext(context)
  // **Membership is decided before the junk test, not after it.**
  //
  // `.pdf` is in BUILD_JUNK_SUFFIXES because a `.pdf` is usually the compiled
  // paper. That test ran first, so it also threw away every PDF FIGURE: a
  // document's `\includegraphics{figures/diagram.pdf}` was junk, was never
  // pushed, and the built document lost the figure while the `.tex` beside it
  // arrived intact. Measured: `figures/plot.png` IS source, `figures/diagram.pdf`
  // NOT source, in the same project.
  //
  // Skip, 2026-08-26, on the distinction: *"a pdf with no corresponding tex or
  // svg is a source"*. The include graph draws the same line exactly rather than
  // by stem-matching — a figure is reached by `\includegraphics` and the
  // compiled paper is reached by nothing, so asking whether a document includes
  // it separates them without needing to look for a companion file.
  //
  // Adding `.pdf` to SOURCE_EXTENSIONS instead would have swept the built paper
  // back in, which is what that suffix list exists to stop.
  //
  // This test also carries the older reason it existed, which has not changed:
  // a reference makes a file a member whatever its extension, and it sits above
  // the format branches deliberately. `b4-outline.md` came in by this route —
  // a Markdown outline beside a LaTeX paper failed the extension test below, so
  // it was never pushed, never watched, and the column made from it froze the
  // moment it was opened, with no build to fail and nothing to report. Asking
  // the parent project's format about a file referenced into it is the
  // "Markdown is less real than TeX" reading that put that bug there.
  if (ctx.referencedRoots.has(rel)) return true
  if (isBuildJunkPath(rel)) return false
  if (rel === ctx.mainFile) return true
  // html and slides push a rendered tree; qmd pushes an unrendered one. All
  // three share the same rule for the same reason: what the document needs is
  // whatever sits beside it — site_libs, _quarto.yml, _extensions, data, images
  // — and there is no reference graph that reveals the set. So everything
  // beside the document is source, except what a local render just made, which
  // only qmd can have because only qmd renders on the far side.
  if (ctx.format === 'html' || ctx.format === 'slides') return true
  if (ctx.format === 'qmd') return !isQuartoRenderOutput(rel, ctx.mainFile)
  const ext = extname(rel).toLowerCase()
  if (ctx.format === 'markdown') return MARKDOWN_DEPENDENCY_EXTENSIONS.has(ext)
  if (!SOURCE_EXTENSIONS.has(ext)) return false

  return true
}

// Once a complete manifest declares a path, membership comes from that
// declaration rather than its extension. Discovery may remain conservative;
// authority validation only enforces containment and generated/junk exclusions.
export function isManagedSourcePath(path, context = {}) {
  const rel = normalizePath(path)
  if (!rel || rel.startsWith('/') || rel.split('/').some(part => part === '..' || part === '')) return false
  if (isLocalToolMetadata(rel)) return false
  if (rel.split('/').some(part => IGNORED_SOURCE_DIRS.has(part))) return false
  const ctx = sourceManifestContext(context)
  const lower = rel.toLowerCase()
  if (DECLARED_MANIFEST_JUNK_SUFFIXES.some(suffix => lower.endsWith(suffix) || lower.includes('_fmt.'))) return false
  if (ctx.format === 'qmd' && isQuartoRenderOutput(rel, ctx.mainFile)) return false
  return true
}

export function isTextSourcePath(path) {
  return TEXT_EXTENSIONS.has(extname(path).toLowerCase())
}

export function diffSourceHashes(localHashes, serverHashes) {
  const local = localHashes || {}
  const server = serverHashes || {}
  const changedPaths = Object.keys(local).filter(p => local[p] !== server[p])
  const deletedFiles = Object.keys(server).filter(p => !(p in local))
  return { changedPaths, deletedFiles }
}

export function normalizeSourceManifest(paths, context = {}) {
  return [...new Set((paths || []).filter(p => typeof p === 'string').map(normalizePath).filter(p => isManagedSourcePath(p, context)))].sort()
}

export function sourceFilesFromApiResponse(response) {
  if (!response || !Array.isArray(response.files) || !response.files.every(p => typeof p === 'string')) {
    throw new Error('Project files response did not include a string files array')
  }
  return response.files
}
