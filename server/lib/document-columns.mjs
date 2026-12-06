import { readdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix } from 'node:path'

import { readProject, sourceDir as getSourceDir, outputDir as getOutputDir, projectPartsRoot, projectDocumentRoots } from './project-store.mjs'
import { paperLeanIndexFile } from './paper-lean.mjs'
import { readProjectPartsManifestAsync } from './project-parts-scanner.mjs'
import { scanMarkdownDependencyClosureAsync } from '../../shared/markdown-deps.mjs'
import { titleFromMarkdown } from '../../shared/markdown-title.mjs'
import { readSourceScanText } from './source-scan-text.mjs'
import { firstDeclaredRoot, buildFormatOf, defaultTexTarget, normalizeDocumentRoots } from '../../shared/document-roots.mjs'
import { isSourcePart } from '../../shared/project-parts.mjs'
import { sourcePartOutputFile } from './source-parts-index.mjs'
import { documentAxes, owningFormat } from '../../shared/document-formats.mjs'
import { decodeHtmlEntities } from './html-toc-extractor.mjs'

export { titleFromMarkdown }

const DEFAULT_COLUMN_WIDTH = 800
const DEFAULT_COLUMN_HEIGHT = 1200
const TASK_DOC_COLUMN_WIDTH = 2200

async function markdownSourceForOutputFile(srcDir, outputFile) {
  if (isAbsolute(outputFile) || outputFile.split('/').includes('..')) return null
  let siblings
  try {
    siblings = await readdir(join(srcDir, dirname(outputFile)), { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
  const sibling = siblings.find(entry => (entry.isFile() || entry.isSymbolicLink()) && /\.(md|markdown)$/i.test(entry.name)
    && markdownColumnFileForSource(entry.name) === basename(outputFile))
  return sibling ? join(dirname(outputFile), sibling.name).replace(/\\/g, '/') : null
}

// Called only after both lazy rendering and built output failed to resolve the
// requested page. A file on disk is not necessarily a standalone document.
// Name that distinction without reading the rejected file's contents.
export async function undeclaredMarkdownPage(name, outputFile, { project = null, srcDir = getSourceDir(name) } = {}) {
  if (!outputFile.endsWith('.html')) return null
  project ||= await readProject(name)
  if (!project || owningFormat(project) === 'markdown') return null
  const sourceFile = await markdownSourceForOutputFile(srcDir, outputFile)
  if (!sourceFile || normalizeDocumentRoots(project.documentRoots, project).some(root => root.path === sourceFile)) return null
  return {
    error: `${sourceFile} exists in project "${name}"'s source tree, but is not reached as a document by its declared roots.`,
    code: 'DOCUMENT_NOT_DECLARED',
    project: name,
    sourceFile,
  }
}

export function markdownColumnFileForSource(path, { defaultColumn = false } = {}) {
  if (defaultColumn) return 'index.html'
  return String(path || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    // A filed Lean document keeps its extension in its page name, so
    // `proof.lean` and `proof.md` beside it are two pages, not one.
    .replace(/\.lean$/i, '.lean.html')
    // A PDF's page is its own HTML page beside the PDF, never the PDF itself.
    .replace(/\.pdf$/i, '.pdf.html')
    .replace(/\.(md|markdown)$/i, '.html')
}

// A Lean file filed as a document (declared with format `lean`, never inferred
// from its extension) is served lazily beside the Markdown columns, rendered by
// the Lean leaf renderer instead of markdown-it.
async function addLeanColumn(columns, { sourceFile, srcDir, title = null, partId = null }) {
  try {
    await readSourceScanText(join(srcDir, sourceFile))
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  const outputFile = markdownColumnFileForSource(sourceFile)
  columns.push({
    id: partId || sourceFile,
    format: 'lean',
    sourceFile,
    sourceRoot: srcDir,
    outputFile,
    file: outputFile,
    width: DEFAULT_COLUMN_WIDTH,
    height: DEFAULT_COLUMN_HEIGHT,
    title: title || posix.basename(sourceFile),
    metadata: partId ? { partId } : {},
  })
}

export async function declaredLeanColumns(name, { project, srcDir = getSourceDir(name), outputFile = null }) {
  const columns = []
  // Only an explicit `lean` declaration names one. Reading the declaration
  // directly keeps another root's legacy format from failing every page.
  for (const root of Array.isArray(project.documentRoots) ? project.documentRoots : []) {
    if (root?.format !== 'lean' || typeof root.path !== 'string') continue
    const path = root.path.replace(/\\/g, '/').replace(/^\.?\//, '')
    if (!path || path.startsWith('/') || path.split('/').includes('..')) continue
    if (outputFile !== null && markdownColumnFileForSource(path) !== outputFile) continue
    await addLeanColumn(columns, { sourceFile: path, srcDir })
  }
  return columns
}

// The PDF roots beside a project's own document: each is its own page, its
// pages extracted when first viewed (pdf-root-page.mjs). When PDF owns the
// build, its roots are that build's target, not these.
export function peerPdfRootPaths(project) {
  if (!project || buildFormatOf(project) === 'pdf') return []
  const paths = []
  for (const root of Array.isArray(project.documentRoots) ? project.documentRoots : []) {
    if (root?.format !== 'pdf' || typeof root.path !== 'string') continue
    const path = root.path.replace(/\\/g, '/').replace(/^\.?\//, '')
    if (!path || path.startsWith('/') || path.split('/').includes('..') || paths.includes(path)) continue
    paths.push(path)
  }
  return paths
}

export async function peerPdfColumns(name, { project, srcDir = getSourceDir(name), outputFile = null }) {
  const columns = []
  for (const sourceFile of peerPdfRootPaths(project)) {
    const file = markdownColumnFileForSource(sourceFile)
    if (outputFile !== null && file !== outputFile) continue
    if (!existsSync(join(srcDir, sourceFile))) continue
    columns.push({
      id: sourceFile, format: 'pdf', sourceFile, sourceRoot: srcDir, outputFile: file, file,
      width: DEFAULT_COLUMN_WIDTH, height: DEFAULT_COLUMN_HEIGHT, title: posix.basename(sourceFile), metadata: {},
    })
  }
  return columns
}

// A TeX root's page when the project's build does not compile TeX (a TeX root
// in a Quarto or deck project): its source, served lazily like a Lean
// document. The extension stays in the page name, as Lean's does, so it never
// collides with a built `<name>.html` beside it.
export function unbuiltSourcePageFile(path) {
  return `${String(path || '').replace(/\\/g, '/').replace(/^\/+/, '')}.html`
}

// The TeX roots of a project whose build another root format owns: peer
// documents built beside that format's roots (other-documents.mjs). Empty when
// TeX owns the build, since its TeX roots are then its own adapter's targets.
export function otherTexRootPaths(project) {
  if (!project || buildFormatOf(project) === 'svg') return []
  const paths = []
  for (const root of Array.isArray(project.documentRoots) ? project.documentRoots : []) {
    if (root?.format !== 'svg' || typeof root.path !== 'string' || !/\.tex$/i.test(root.path)) continue
    const path = root.path.replace(/\\/g, '/').replace(/^\.?\//, '')
    if (!path || path.startsWith('/') || path.split('/').includes('..') || paths.includes(path)) continue
    paths.push(path)
  }
  return paths
}

export async function unbuiltTexColumns(name, { project, srcDir = getSourceDir(name), outputFile = null }) {
  const builder = documentAxes(project).renderer
  const columns = []
  for (const sourceFile of otherTexRootPaths(project)) {
    const file = unbuiltSourcePageFile(sourceFile)
    if (outputFile !== null && file !== outputFile) continue
    try {
      await readSourceScanText(join(srcDir, sourceFile))
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    // Built when the project's last build compiled it (otherTexTargets);
    // otherwise the page is the source, marked unbuilt.
    const built = (Array.isArray(project.otherTexTargets) ? project.otherTexTargets : [])
      .find(target => target?.mainFile === sourceFile && target.texBase && Number(target.pages) > 0) || null
    columns.push({
      id: sourceFile, format: 'tex-source', builder, built, sourceFile, sourceRoot: srcDir, outputFile: file, file,
      width: DEFAULT_COLUMN_WIDTH, height: DEFAULT_COLUMN_HEIGHT, title: posix.basename(sourceFile), metadata: {},
    })
  }
  return columns
}

// Any project — regardless of its own top-level format — can have markdown
// parts, and every part always renders through the markdown renderer. This
// is the one place that reads the parts manifest into renderable columns;
// listMarkdownDocumentColumns (main file + parts) and listProjectPartColumns
// (parts only, for a non-markdown project's main doc) both build on it.
export async function listDocumentColumns(name, { project = null, srcDir = getSourceDir(name) } = {}) {
  project ||= await readProject(name)
  if (!project) return []
  if (owningFormat(project) === 'markdown') return listMarkdownDocumentColumns(name, { project, srcDir })
  return []
}

// Documents available to select from Projects. This is deliberately separate
// from listMarkdownDocumentColumns: reachability makes a file selectable as a
// document, never a page or chapter of the document that links to it.
export async function listMarkdownProjectDocuments(name, { project = null, srcDir = getSourceDir(name) } = {}) {
  project ||= await readProject(name)
  if (!project || owningFormat(project) !== 'markdown') return []
  const configuredFile = String(firstDeclaredRoot(project, 'markdown') || 'index.md').replace(/\\/g, '/').replace(/^\.?\//, '')
  const closure = await scanMarkdownDependencyClosureAsync(configuredFile, srcDir)
  const documents = []
  for (const sourceFile of closure.markdown) {
    await addMarkdownColumn(documents, {
      sourceFile,
      outputFile: markdownColumnFileForSource(sourceFile, { defaultColumn: sourceFile === configuredFile }),
      srcDir,
    })
  }
  for (const part of await listProjectPartColumns(name, { srcDir })) {
    if (!part.sourceFile || !documents.some(existing => existing.sourceFile === part.sourceFile)) documents.push(part)
  }
  return documents
}

// Every markdown page the `/docs` route serves without a build artifact — the
// markdown project's own columns, plus the markdown parts and markdown roots
// of a project whose main document is another format. The route resolves a
// request through this same list (with the linked-document fallback below),
// and the toc-marks currency probe asks it whether a page is lazily served:
// a page rendered from current source on every view has no output-file mtime
// to compare against, and stating a file that was deliberately never written
// reads as "never rendered". One list, both readers, so serve and probe
// cannot disagree about what is lazy.
export async function listLazyMarkdownColumns(name, { project = null, srcDir = getSourceDir(name), outputFile = null } = {}) {
  project ||= await readProject(name)
  if (!project) return []
  const selected = columns => outputFile === null ? columns : columns.filter(column => column.file === outputFile)
  // A shared document's transient part is served at its own address only; it
  // is never listed as one of the project's documents.
  const transient = outputFile === null ? [] : selected(await listProjectPartColumns(name, { srcDir, transient: 'only' }))
  const lean = [
    ...await declaredLeanColumns(name, { project, srcDir, outputFile }),
    ...await unbuiltTexColumns(name, { project, srcDir, outputFile }),
    ...await peerPdfColumns(name, { project, srcDir, outputFile }),
  ]
  if (owningFormat(project) === 'markdown') return [...selected(await listDocumentColumns(name, { project, srcDir })), ...transient, ...lean]
  const parts = [...selected(await listProjectPartColumns(name, { srcDir })), ...transient, ...lean]
  // A built QMD/TeX page usually has no Markdown counterpart. Do not scan
  // every document's include graph just to establish that absence: a deck
  // request otherwise reads the whole course before serving its built HTML.
  if (outputFile !== null) {
    // Match through the same formatter as roots, including .MD/.Markdown.
    if (!await markdownSourceForOutputFile(srcDir, outputFile)) return parts
  }
  const roots = []
  for (const root of await projectDocumentRoots(name, { project })) {
    if (root?.format !== 'markdown') continue
    if (outputFile !== null && markdownColumnFileForSource(root.path) !== outputFile) continue
    const column = await markdownProjectRootColumn(name, root.path, { srcDir })
    if (column) roots.push(column)
  }
  return [...parts, ...roots]
}

// An explicitly linked Markdown root is one document, even when its parent
// project is TeX. Its output identity follows its source path so sibling roots
// cannot collapse onto a shared index.html.
export async function markdownProjectRootColumn(name, sourceFile, { srcDir = getSourceDir(name) } = {}) {
  const normalized = String(sourceFile || '').replace(/\\/g, '/').replace(/^\.?\//, '')
  if (!normalized || normalized.split('/').includes('..') || !/\.(md|markdown)$/i.test(normalized)) return null
  const columns = []
  await addMarkdownColumn(columns, {
    sourceFile: normalized,
    outputFile: markdownColumnFileForSource(normalized),
    srcDir,
  })
  return columns[0] || null
}

// Markdown-part columns for a project whose own main document is NOT
// markdown (e.g. a LaTeX/svg project's scratch/notes parts). Excludes the
// project's own main-document concept entirely — that's rendered by
// whatever pipeline already owns this project's format.
// `srcDir` is accepted for signature compatibility with the other column
// listers and deliberately not used to read a part: a part's `path` is relative
// to the PARTS root, which is no longer the source directory. Reading it against
// `srcDir` is how a part would silently vanish from this list — addMarkdownColumn
// returns on ENOENT rather than throwing.
export async function listProjectPartColumns(name, { srcDir: _srcDir = getSourceDir(name), transient = 'exclude' } = {}) {
  const columns = []
  const manifestRoot = projectPartsRoot(name)
  const manifest = await readProjectPartsManifestAsync(manifestRoot)
  for (const part of manifest.parts || []) {
    if ((part.metadata?.transient === true) !== (transient === 'only')) continue
    if (isSourcePart(part)) {
      columns.push(sourcePartColumn(part))
      continue
    }
    const sourceFile = String(part.path || part.storage?.path || '').replace(/\\/g, '/')
    if (/\.lean$/i.test(sourceFile)) {
      await addLeanColumn(columns, { sourceFile, srcDir: manifestRoot, title: part.title, partId: part.id })
      continue
    }
    if (!sourceFile || !/\.(md|markdown)$/i.test(sourceFile)) continue
    await addMarkdownColumn(columns, {
      sourceFile,
      outputFile: markdownColumnFileForSource(sourceFile),
      srcDir: manifestRoot,
      title: part.title,
      partId: part.id,
      kind: part.kind,
    })
  }
  if (transient !== 'only') await addPaperLeanColumn(columns, name)
  return columns
}

// The paper's Lean, generated by the build beside the paper's own outputs
// (server/lib/paper-lean.mjs): one Markdown column per paper page that has
// items, each read level with its page. They share the role 'paper-lean' and
// the title "Paper ⇄ Lean": one set.
async function addPaperLeanColumn(columns, name) {
  const project = await readProject(name)
  const paper = defaultTexTarget(project)?.mainFile
  if (!paper) return
  const outDir = getOutputDir(name)
  let sections = []
  try { sections = JSON.parse(await readFile(join(outDir, paperLeanIndexFile(paper)), 'utf8')) } catch { return }
  for (const { file, target, page, height } of Array.isArray(sections) ? sections : []) {
    if (typeof file !== 'string' || file.split('/').includes('..')) continue
    const before = columns.length
    await addMarkdownColumn(columns, { sourceFile: file, outputFile: file.replace(/\.md$/, '.html'), srcDir: outDir, title: 'Paper ⇄ Lean', paperLeanTarget: target })
    if (columns.length > before) Object.assign(columns.at(-1), { tldaRole: 'paper-lean', paperPage: { target, page },
      ...(Number.isFinite(height) && height > 0 ? { height } : {}) })
  }
}

// A source Part's column: a window onto another project's accepted source.
// It has no source file or root here; the /docs route reads the source
// project's head for `storage` on every request, after that project's checks.
function sourcePartColumn(part) {
  const outputFile = sourcePartOutputFile(part.id)
  const format = /\.lean$/i.test(part.storage.path) ? 'lean' : 'markdown'
  return {
    id: part.id, format, sourceFile: null, sourceRoot: null, outputFile, file: outputFile,
    width: DEFAULT_COLUMN_WIDTH, height: DEFAULT_COLUMN_HEIGHT, title: part.title || posix.basename(part.storage.path),
    storage: { type: 'source', project: part.storage.project, path: part.storage.path },
    metadata: { partId: part.id, kind: 'source' },
  }
}

// Placement is explicit. This helper describes separate project documents; it
// must not synthesize a side-by-side column group for them.
export function pageInfoFromDocumentColumns(_name, columns) {
  return columns.map(columnPageInfo)
}

async function listMarkdownDocumentColumns(name, { project, srcDir }) {
  const columns = []
  const configuredFile = String(firstDeclaredRoot(project, 'markdown') || 'index.md').replace(/\\/g, '/').replace(/^\.?\//, '')
  await addMarkdownColumn(columns, {
    sourceFile: configuredFile,
    outputFile: markdownColumnFileForSource(configuredFile, { defaultColumn: true }),
    srcDir,
  })

  // A markdown project's document is its main file. Documents it links to are
  // other documents — they are not pages of this one, and reachability is not a
  // way of becoming one. Walking the link closure in here is what turned every
  // linked file into a chapter: its own canvas page, and its headings merged
  // into this document's TOC. Skip, 2026-08-13 01:58 EDT, on where chapters can
  // come from at all: "the only way we have of creating a fucking book is
  // fucking, like, quarto fucking book like config yaml files. it's a fucking
  // format... That's the design."
  //
  // Rendering a linked document is a separate question from listing this
  // document's pages, and the docs route answers it from the project source.

  for (const column of await listProjectPartColumns(name, { srcDir })) {
    if (column.sourceFile && columns.some(existing => existing.sourceFile === column.sourceFile)) continue
    columns.push(column)
  }

  return columns
}

async function addMarkdownColumn(columns, { sourceFile, outputFile, srcDir, title = null, partId = null, kind = null, paperLeanTarget = null }) {
  const absPath = join(srcDir, sourceFile)
  let source
  try {
    source = await readSourceScanText(absPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  columns.push({
    id: partId || sourceFile,
    format: 'markdown',
    sourceFile,
    // The directory `sourceFile` is relative to. Carried on the column because
    // parts and project documents no longer share a root, and a renderer that
    // assumes `source/` reads the wrong file for one of them. Set from the
    // srcDir this column was actually listed against, never inferred.
    sourceRoot: srcDir,
    outputFile,
    file: outputFile,
    width: kind === 'task-doc' ? TASK_DOC_COLUMN_WIDTH : DEFAULT_COLUMN_WIDTH,
    height: DEFAULT_COLUMN_HEIGHT,
    title: title || titleFromMarkdown(source) || posix.basename(String(sourceFile || '').replace(/\\/g, '/')).replace(/\.(md|markdown)$/i, ''),
    ...(paperLeanTarget === null ? {} : {
      paperLeanEntries: [...source.matchAll(/<span id="lean-label-[^"]+" data-lean-label="([^"]+)"(?: data-lean-target="([^"]+)")?>/g)]
        .map(([, label, target]) => ({ label: decodeHtmlEntities(label), target: target ? decodeHtmlEntities(target) : paperLeanTarget })),
    }),
    metadata: {
      ...(partId ? { partId } : {}),
      ...(kind ? { kind } : {}),
    },
  })
}

function columnPageInfo(column) {
  return {
    file: column.outputFile,
    width: column.width,
    height: column.height,
    title: column.title,
    format: column.format,
    source: {
      type: 'project-source',
      format: column.format,
      file: column.sourceFile,
    },
    ...(Object.keys(column.metadata || {}).length ? { metadata: column.metadata } : {}),
    ...(column.tldaRole ? { tldaRole: column.tldaRole } : {}),
    ...(column.paperPage ? { paperPage: column.paperPage } : {}),
    ...(column.paperLeanEntries ? { paperLeanEntries: column.paperLeanEntries } : {}),
  }
}

/** The column for a markdown file of this project that is not one of this
 *  document's pages — a document the main file links to. Listing this
 *  document's pages and rendering another document of the same project are
 *  different questions, and only the first one is the page list. Returns null
 *  for anything that does not resolve to a markdown file inside the project's
 *  source, which is the same containment rule every other source path obeys. */
export async function markdownDocumentColumnForOutputFile(name, outputFile, { srcDir = getSourceDir(name) } = {}) {
  const requested = String(outputFile || '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!requested.endsWith('.html') || requested.split('/').includes('..')) return null
  const stem = requested.replace(/\.html$/, '')
  const columns = []
  for (const extension of ['.md', '.markdown']) {
    await addMarkdownColumn(columns, {
      sourceFile: `${stem}${extension}`,
      outputFile: requested,
      srcDir,
    })
    if (columns.length > 0) return columns[0]
  }
  return null
}
