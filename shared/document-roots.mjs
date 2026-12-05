import path from 'node:path'
import { scanMarkdownDeps } from './markdown-deps.mjs'
import { scanTexDeps } from './tex-deps.mjs'

// `lean` is a declared format only: a Lean file a person files as a document
// (an upload with no live source gets one) is declared with it. It is not in
// DOCUMENT_EXTENSION_FORMATS below, so a `.lean` file is never inferred to be
// a document -- the Lean companions beside a paper stay source, not documents.
const DOCUMENT_FORMATS = new Set(['svg', 'png', 'html', 'diff', 'slides', 'markdown', 'qmd', 'pdf', 'lean'])

export function normalizeDocumentRoots(documentRoots, { mainFile = null, mainFormat = null, existing = [] } = {}) {
  const roots = Array.isArray(documentRoots) ? documentRoots : []
  const primary = typeof mainFile === 'string' ? mainFile.replace(/\\/g, '/').replace(/^\.?\//, '') : null
  if (mainFormat != null && !DOCUMENT_FORMATS.has(mainFormat)) {
    throw new Error(`Document root ${JSON.stringify(mainFile)} has unsupported explicit format ${JSON.stringify(mainFormat)}`)
  }
  const previousFormats = new Map((Array.isArray(existing) ? existing : [])
    .filter(root => root && typeof root.path === 'string' && DOCUMENT_FORMATS.has(root.format))
    .map(root => [root.path.replace(/\\/g, '/').replace(/^\.?\//, ''), root.format]))
  const result = []
  const seen = new Set()
  for (const value of roots) {
    const path = typeof value === 'string' ? value : value?.path
    if (typeof path !== 'string' || !path.trim()) continue
    const normalizedPath = path.replace(/\\/g, '/').replace(/^\.?\//, '')
    if (!normalizedPath || seen.has(normalizedPath)) continue
    // Explicit per-root choice, explicit primary choice, existing declaration,
    // then the file's own type. Project metadata is never a format choice.
    const candidateFormat = (typeof value === 'object' ? value.format : null)
      ?? (normalizedPath === primary ? mainFormat : null)
    if (candidateFormat != null && !DOCUMENT_FORMATS.has(candidateFormat)) {
      throw new Error(`Document root ${JSON.stringify(normalizedPath)} has unsupported explicit format ${JSON.stringify(candidateFormat)}`)
    }
    const rootFormat = candidateFormat ?? previousFormats.get(normalizedPath) ?? formatForDocumentPath(normalizedPath)
    if (!rootFormat) throw new Error(`Document root ${JSON.stringify(normalizedPath)} has no declared format and its file type cannot be inferred`)
    result.push({ path: normalizedPath, format: rootFormat })
    seen.add(normalizedPath)
  }
  if (result.length === 0 && typeof mainFile === 'string' && mainFile.trim()) {
    return normalizeDocumentRoots([{ path: mainFile, format: mainFormat }], { existing })
  }
  return result
}

/**
 * The root format whose adapter runs a project's build.
 *
 * A project has no format; its roots do. A build still writes one manifest per
 * project, so until each root has its own, one format among the declared roots
 * owns it: the first of BUILD_OWNER_ORDER present. TeX roots beside another
 * owner build as peer documents in the same build (other-documents.mjs).
 * Markdown and Lean roots are served from source and own the build only when
 * no compiled format does; Markdown owns it over a PDF. A PDF owns the build
 * only when no other built format is declared: beside Markdown or TeX it is a
 * page of its own (pdf-root-page.mjs). Null when the project declares no
 * document.
 */
const BUILD_OWNER_ORDER = ['qmd', 'html', 'slides', 'svg', 'markdown', 'pdf']

export function buildFormatOf(project) {
  const formats = new Set(normalizeDocumentRoots(project?.documentRoots, { mainFile: project?.mainFile ?? null }).map(root => root.format))
  return BUILD_OWNER_ORDER.find(format => formats.has(format)) ?? null
}

/**
 * Declared roots this build does not render: a second format that needs its
 * own build while one owner writes the project's single manifest. TeX roots are not among them unless TeX owns the build — they are
 * peers (other-documents.mjs) — Markdown and Lean need no build, and a PDF
 * beside another owner is served as its own page (pdf-root-page.mjs).
 */
export function rootsOutsideBuild(project) {
  const owner = buildFormatOf(project)
  const built = new Set([owner, 'svg', 'markdown', 'lean', 'pdf'])
  return normalizeDocumentRoots(project?.documentRoots, { mainFile: project?.mainFile ?? null })
    .filter(root => !built.has(root.format))
}

/**
 * The first declared root, or the first of `format` -- where a project's
 * landing page and its shared middle scope (a Markdown project's macros) come
 * from, now that a project has no main file. Null when there is none.
 */
export function firstDeclaredRoot(project, format = null) {
  const roots = normalizeDocumentRoots(project?.documentRoots, { mainFile: project?.mainFile ?? null })
  return (format ? roots.find(root => root.format === format) : roots[0])?.path ?? null
}

/**
 * The TeX target a request means when it names none: the first target the
 * last build recorded, else the first declared TeX root. `{ texBase, mainFile }`
 * (`mainFile` here is the target's own root, as in `project.targets`), or null
 * for a project with no TeX root. Never the project record's own main file --
 * a project has no main document.
 */
export function defaultTexTarget(project) {
  const target = (Array.isArray(project?.targets) ? project.targets : []).find(t => t?.texBase && t?.mainFile)
  if (target) return { texBase: target.texBase, mainFile: target.mainFile }
  const root = normalizeDocumentRoots(project?.documentRoots, { mainFile: project?.mainFile ?? null })
    .find(candidate => candidate.format === 'svg' && /\.tex$/i.test(candidate.path))
  return root ? { texBase: path.basename(root.path, path.extname(root.path)), mainFile: root.path } : null
}

export function latexDocumentRootPaths(documentRoots, { mainFile = null, xrSiblings = [] } = {}) {
  const declared = normalizeDocumentRoots(documentRoots, { mainFile })
    .filter(root => root.format === 'svg' && /\.tex$/i.test(root.path))
    .map(root => root.path)
  return [...new Set([mainFile, ...declared, ...xrSiblings].filter(Boolean))]
}

// Project membership includes lazily served Markdown beside compiled documents.
// Keep the declared format when selecting roots for Quarto, including an
// explicitly Quarto-rendered .md root; do not route every member to that compiler.
export function quartoDocumentRootPaths(paths, project = {}) {
  const clean = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '')
  const formats = new Map((project.documentRoots || [])
    .filter(root => root && typeof root === 'object' && root.path && root.format)
    .map(root => [clean(root.path), root.format]))
  return paths.filter(path => {
    const normalized = clean(path)
    const format = formats.get(normalized)
      || (normalized === clean(project.mainFile || '') ? project.format : null)
      || formatForDocumentPath(normalized) || project.format
    return format === 'qmd'
  })
}

/**
 * document-roots.mjs — the documents a project has, COMPUTED from its branch.
 *
 * Skip, 2026-08-26: *"document roots is just a computed property of the git
 * branch"*, and then the rule itself: *"create the directed include graph. roots
 * are roots"*.
 *
 * That replaces a stored `documentRoots` field written once at link time from
 * whatever `--root` arguments the CLI happened to get. Nothing ever recomputed
 * it, so a project's idea of its own documents was a snapshot of the moment
 * somebody linked it: add a paper to the branch and the project still described
 * the old tree. Every failure this file exists to end is the stored copy
 * disagreeing with the branch.
 *
 * **One rule, every format.** A document is a node in the include graph with
 * nothing pointing at it. There is no per-format test, no `\documentclass`
 * check, and no primary — a project has the documents it has, and asking which
 * one is "the" document is the question that produced the bug where a page URL
 * was built from one name and served under another.
 *
 * **`\externaldocument` is deliberately NOT an edge**, and this is the case to
 * protect. Two papers that cross-reference each other with `xr` each read the
 * other's `.aux` and compile separately; they are two documents. If xr were an
 * include edge they would form a cycle with nothing pointing in from outside,
 * the graph would report ZERO roots, and every document in the project would
 * disappear at once. `scanTexDeps` collects eight edge kinds and xr is not among
 * them — verified, not assumed.
 */




/**
 * Extensions that can BE a document. Everything else in the tree -- images,
 * `.sty`, `.bib`, `.cls` -- is only ever something a document points at.
 *
 * Kept as a map rather than a list because the format is the other half of what
 * a caller needs, and deriving it separately is how two places end up
 * disagreeing about what a `.qmd` is.
 */
const DOCUMENT_EXTENSION_FORMATS = new Map([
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

/** Extensions whose contents can point at other files. */
const SCANNABLE = new Set(['.tex', '.md', '.markdown', '.qmd'])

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
  return DOCUMENT_EXTENSION_FORMATS.get(path.extname(String(file || '')).toLowerCase()) || null
}

const normalize = value => String(value || '').replace(/\\/g, '/').replace(/^\.?\/+/, '')



/**
 * Everything `file` points at, as project-relative paths.
 *
 * Resolved against the file's OWN directory, because an include is written
 * relative to the file that writes it. Resolving against the project root
 * instead would leave a subdirectory's includes unmatched, and an unmatched
 * edge does not merely lose a link -- it promotes the included file to a root,
 * so a chapter shows up as a document of its own.
 */
async function edgesFrom(file, read) {
  const ext = path.extname(file).toLowerCase()
  if (!SCANNABLE.has(ext)) return []
  let content
  try {
    content = await read(file)
    if (content == null) return []
  } catch (error) {
    // A resource bound is an incomplete graph, not an unreadable leaf. Do not
    // silently turn files included by an oversized document into roots.
    if (error?.code === 'SOURCE_SCAN_TOO_LARGE') throw error
    // Listed on the branch but unreadable here. It contributes no edges, which
    // leaves it a root -- the honest answer, since nothing can be shown to
    // include it.
    return []
  }
  const dir = path.posix.dirname(file)
  const resolve = ref => normalize(path.posix.normalize(path.posix.join(dir === '.' ? '' : dir, normalize(ref))))

  if (ext === '.tex') {
    // `implicit` is the extension list TeX would try, so `\input{intro}` reaches
    // `intro.tex`. Emitting both the bare and the extended form costs nothing
    // and misses neither.
    return scanTexDeps(content).flatMap(dep => {
      const base = resolve(dep.ref)
      return [base, ...(dep.implicit || []).map(suffix => base.endsWith(suffix) ? base : `${base}${suffix}`)]
    })
  }
  // `scanMarkdownDeps` takes a base directory only to fill in each dep's
  // absolute path, which is not used here -- the edge is resolved above from
  // `ref`, in posix terms, so the graph does not depend on where the tree is
  // mounted. That independence is the point: the same graph has to answer
  // identically for a checkout and for a materialized directory on the server.
  // Navigation links (`[text](paper.tex#L42)`, `<a href>`) are not edges: a link
  // points at a document, it does not include it. Counted as one, a note that
  // linked into a paper by line demoted the paper from being a document.
  return scanMarkdownDeps(content, dir, { includeNavigationLinks: false }).map(dep => resolve(dep.ref))
}

/**
 * The documents in a tree: nodes in the include graph with no incoming edge.
 *
 * Takes the file list rather than discovering it, because WHERE the tree is
 * differs by caller and getting that wrong is silent. The server's
 * `projects/<name>/source` is a materialized directory and **not a git work
 * tree** — `git ls-files` there exits non-zero and lists nothing — so a version
 * of this that only knew how to run `ls-files` would have returned "this
 * project has no documents" on the one machine that serves them. Measured on
 * the live box before this was split.
 *
 * `read(file)` returns the file's text, or null/throws if unreadable.
 *
 * With `roots`, scan only the include closure of those entry points. Omit it
 * for initial discovery in a checkout whose document roots are not yet known.
 * Returns `[{ path, format }]`, in the order the listing gave, so the result is
 * stable between calls rather than dependent on scan order.
 */
export async function documentRootsIn(files, read, { roots = files } = {}) {
  const candidates = files.filter(file => DOCUMENT_EXTENSION_FORMATS.has(path.extname(file).toLowerCase()))
  if (candidates.length === 0) return []

  const included = new Set()
  const available = new Set(files)
  const reached = new Set()
  const pending = [...roots]
  // Read and scan one source at a time. Fan-out retains every decoded source
  // while synchronous scanners allocate their own strings and match arrays.
  for (let i = 0; i < pending.length; i++) {
    const file = pending[i]
    if (!available.has(file) || reached.has(file)) continue
    reached.add(file)
    for (const target of await edgesFrom(file, read)) {
      // A file that includes ITSELF is not thereby a non-root. Left-recursive
      // input is a broken document, not a chapter of something else, and
      // counting it would make the document vanish from the project.
      if (target && target !== file) {
        included.add(target)
        if (available.has(target) && !reached.has(target)) pending.push(target)
      }
    }
  }

  return normalizeDocumentRoots(candidates.filter(file => reached.has(file) && !included.has(file)))
}




/**
 * The document roots a `project link` should DECLARE.
 *
 * Lives here, beside `normalizeDocumentRoots`, because it is the same question:
 * what does this project say its documents are. It was previously inline in the
 * CLI as a two-branch expression, which made it untestable without a running
 * daemon -- the CLI binds to the daemon before it writes the record, so nothing
 * short of a full environment could observe the answer.
 *
 * The rule, and the whole reason it is a named function:
 *
 *   - roots were supplied  -> declare those
 *   - CREATING a project   -> derive from the main file, because a new project
 *                             has no declaration to preserve
 *   - RELINKING an existing project -> **whatever it already declares, including
 *                             nothing**
 *
 * That last case is the one that had no expression before. An existing project
 * declaring no roots is answering the question, not failing to; deriving roots
 * for it writes a declaration on its behalf during what is supposed to be a
 * repair.
 */
export function documentRootsToDeclare({ supplied = [], existing = [], mainFile = null, mainFormat = null, projectExists = false } = {}) {
  const suppliedRoots = Array.isArray(supplied) ? supplied.filter(Boolean) : []
  // Stored formats are prior declarations, not newly stated overrides. Passing
  // their paths lets an explicit CLI primary choice override just that root.
  const roots = suppliedRoots.length ? suppliedRoots
    : projectExists ? (Array.isArray(existing) ? existing : []).map(root => typeof root === 'string' ? root : root?.path)
      : mainFile ? [mainFile] : []
  return normalizeDocumentRoots(roots, { mainFile: roots.length ? mainFile : null, mainFormat, existing })
}
