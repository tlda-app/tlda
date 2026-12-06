import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DOCUMENT_MANIFEST_FILE, normalizeDocumentManifest, readDocumentManifest } from './document-manifest.mjs'
import { buildFormatOf, normalizeDocumentRoots, rootsOutsideBuild } from '../../shared/document-roots.mjs'
import { readOriginManifest } from '../../shared/origin-document.mjs'

/**
 * One document manifest per declared root, and the project's index of them.
 *
 * A project is a set of documents, each with its own format. The build still
 * writes one `document-manifest.json` for the format that owns it; this splits
 * that manifest by root, adds the TeX documents built beside it
 * (other-documents.mjs), and lists every declared root -- built or not, and
 * why not -- in `documents.json`. Each per-root manifest has the shape every
 * document reader already takes (kind `tlda-document`), so a reader needs to
 * learn which file to open, not a new format.
 *
 * Written beside the project manifest, which is unchanged; readers move to
 * these in a later step.
 */

export const DOCUMENT_INDEX_FILE = 'documents.json'
export const ROOT_MANIFEST_DIR = 'documents'

export const rootManifestPath = root => `${ROOT_MANIFEST_DIR}/${root}.json`

const texBaseOf = root => basename(root, '.tex')

// Which declared root a page of the build's manifest belongs to: the root its
// own source names, a TeX root by its page-name prefix, or -- when the build's
// format has exactly one root -- that root.
function pageRoot(page, roots, ownRoots) {
  const named = page?.source?.file
  if (named && roots.has(named)) return named
  const tex = ownRoots.find(root => /\.tex$/i.test(root) && page.file.startsWith(`${texBaseOf(root)}-page-`))
  if (tex) return tex
  return ownRoots.length === 1 ? ownRoots[0] : null
}

// A root's own labels: its source format and renderer from its declared
// format, and its document format from the view its builder declared -- never
// from the project record.
const ROOT_SOURCE = {
  svg: { format: 'tex', renderer: 'latex' },
  markdown: { format: 'md', renderer: 'markdown' },
  qmd: { format: 'qmd', renderer: 'quarto' },
  pdf: { format: 'pdf', renderer: 'identity' },
  html: { format: 'html', renderer: 'identity' },
  slides: { format: 'html', renderer: 'identity' },
}

function documentFormatOfView(view) {
  if (view.kind === 'slides' || view.capabilities?.presentation) return 'slides'
  return view.kind === 'html-pages' ? 'html' : 'paged'
}

// A TeX root is a deck or a paper by its own source (`slides`), whatever the
// rest of its build is; every other root by the view its builder declared.
function labelled(manifest, rootFormat, slides) {
  const source = ROOT_SOURCE[rootFormat]
  const view = rootFormat === 'svg' && typeof slides === 'boolean'
    ? { ...manifest.view, capabilities: { ...manifest.view.capabilities, presentation: slides } }
    : manifest.view
  return {
    ...manifest,
    source: { ...manifest.source, ...(source || {}) },
    document: { ...manifest.document, format: documentFormatOfView(view) },
    view,
  }
}

const UNBUILT_REASON = {
  markdown: 'served from source on request',
  lean: 'served from source on request',
  // Beside another format, a PDF's pages are extracted when it is first viewed.
  pdf: 'pages extracted on first view',
}

/**
 * The per-root manifests and the index for one build.
 *
 * `manifest` is the build's project manifest; `otherTexTargets` the TeX
 * documents compiled beside it; `paperSize(texBase)` the page size of a TeX
 * document's output, `{ width, height }`.
 */
export function rootManifests(project, manifest, { otherTexTargets = [], paperSize, slidesRoots = null } = {}) {
  const slidesOf = root => slidesRoots ? slidesRoots.has(root) : undefined
  const declared = normalizeDocumentRoots(project?.documentRoots)
  const roots = new Set(declared.map(root => root.path))
  // The roots of the format whose adapter ran -- from the roots, not from the
  // manifest's source labels, which still come from the record's format.
  const ownFormat = buildFormatOf(project)
  const ownRoots = declared.filter(root => root.format === ownFormat).map(root => root.path)

  const pagesByRoot = new Map()
  const unassigned = []
  for (const page of manifest.pages) {
    const root = pageRoot(page, roots, ownRoots)
    if (!root) { unassigned.push(page.file); continue }
    if (!pagesByRoot.has(root)) pagesByRoot.set(root, [])
    pagesByRoot.get(root).push(page)
  }

  const formatOf = new Map(declared.map(root => [root.path, root.format]))
  const manifests = new Map()
  for (const [root, pages] of pagesByRoot) {
    manifests.set(root, normalizeDocumentManifest(labelled({ ...manifest, source: { ...manifest.source, root }, pages }, formatOf.get(root), slidesOf(root))))
  }
  for (const target of Array.isArray(otherTexTargets) ? otherTexTargets : []) {
    if (!target?.mainFile || !target.texBase || !(Number(target.pages) > 0) || manifests.has(target.mainFile)) continue
    const size = paperSize(target.texBase)
    const slides = slidesOf(target.mainFile) === true
    manifests.set(target.mainFile, normalizeDocumentManifest({
      version: 1,
      kind: 'tlda-document',
      source: { format: 'tex', renderer: 'latex', root: target.mainFile },
      document: { format: slides ? 'slides' : 'paged' },
      pages: Array.from({ length: Number(target.pages) }, (_, i) => ({
        file: `${target.texBase}-page-${i + 1}.svg`, width: size.width, height: size.height,
      })),
      assets: [],
      // A TeX document built beside another format has no source mapping yet.
      sourceMapping: 'none',
      view: { kind: 'svg-pages', capabilities: { presentation: slides, sourceMapping: false, searchableText: false } },
    }))
  }

  const outside = new Map(rootsOutsideBuild(project).map(root => [root.path, root.format]))
  const owner = buildFormatOf(project)
  const documents = declared.map(({ path, format }) => {
    if (path.startsWith('/') || path.split('/').includes('..')) return { root: path, format, built: false, manifest: null, reason: 'the root path leaves the project' }
    // `owner` marks the format whose document the viewer opens as the
    // project's own until every root is an equal column.
    // `document` is what the root's pages are -- paged, html or slides -- the
    // build's fact a reader needs without opening the manifest.
    if (manifests.has(path)) return { root: path, format, built: true, manifest: rootManifestPath(path), document: manifests.get(path).document.format, ...(format === owner ? { owner: true } : {}) }
    const reason = UNBUILT_REASON[format]
      || (outside.has(path) ? `not built: a build writes one manifest per project, and this project's belongs to its ${ownFormat} roots` : 'not built by this build')
    return { root: path, format, built: false, manifest: null, reason }
  })
  const index = {
    version: 1,
    kind: 'tlda-document-index',
    documents,
    ...(unassigned.length ? { unassignedPages: unassigned } : {}),
  }
  return { index, manifests }
}

/** Replace the project's per-root manifests and index in `outDir`. */
export function writeRootManifests(outDir, project, manifest, options) {
  const { index, manifests } = rootManifests(project, manifest, options)
  const dir = join(outDir, ROOT_MANIFEST_DIR)
  rmSync(dir, { recursive: true, force: true })
  for (const [root, rootManifest] of manifests) {
    if (root.startsWith('/') || root.split('/').includes('..')) continue
    const file = join(outDir, rootManifestPath(root))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(rootManifest, null, 2)}\n`)
  }
  writeFileSync(join(outDir, DOCUMENT_INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`)
  return index
}

/** The project's document index, or null for output built before it existed. */
export function readDocumentIndex(outDir) {
  const path = join(outDir, DOCUMENT_INDEX_FILE)
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * The project's built documents, each `{ root, manifest }`.
 *
 * Output built before the index existed has only the project manifest; it is
 * read as one document whose root is the manifest's own, so a reader keeps
 * working until the project next builds.
 */
export function readProjectDocuments(outDir) {
  const index = readDocumentIndex(outDir)
  if (!index) {
    const manifest = readDocumentManifest(outDir)
    return manifest ? [{ root: manifest.source?.root ?? null, owner: true, manifest }] : []
  }
  return index.documents.filter(document => document.built && document.manifest).map(document => ({
    root: document.root,
    owner: document.owner === true,
    manifest: normalizeDocumentManifest(JSON.parse(readFileSync(join(outDir, document.manifest), 'utf8'))),
  }))
}

/**
 * What each declared root is, for a project listing: `{ root, format, built,
 * document }`, where `document` is what its pages are (paged, html or slides)
 * -- the last build's fact, read from the build's own output. An index written
 * before it carried `document` is answered from the root's manifest; output
 * from before the index, from the project manifest. No output: none.
 */
export async function readDocumentSummaries(outDir) {
  const readJson = async path => JSON.parse(await readFile(join(outDir, path), 'utf8'))
  if (!existsSync(join(outDir, DOCUMENT_INDEX_FILE))) {
    if (!existsSync(join(outDir, DOCUMENT_MANIFEST_FILE))) return []
    const manifest = await readJson(DOCUMENT_MANIFEST_FILE)
    return [{ root: manifest.source?.root ?? null, built: true, document: manifest.document?.format ?? null }]
  }
  const index = await readJson(DOCUMENT_INDEX_FILE)
  return Promise.all(index.documents.map(async ({ root, format, built, manifest, document }) => ({
    root, format, built: built === true,
    document: document ?? (built && manifest ? (await readJson(manifest)).document?.format ?? null : null),
  })))
}

/**
 * How a served HTML file is shown -- the reveal bridge or the html one -- for
 * a project whose build is owned by `ownerFormat`. A Quarto root renders a
 * deck or a page, and its built manifest says which: the document listing the
 * file as a page, else the build's Quarto document (a deck's assets are no
 * page of it). Every other format is shown as itself.
 */
export function servedViewFormat(outDir, file, ownerFormat) {
  if (ownerFormat !== 'qmd') return ownerFormat ?? undefined
  const documents = readProjectDocuments(outDir)
  const document = documents.find(candidate => candidate.manifest.pages.some(page => page.file === file))
    || documents.find(candidate => candidate.manifest.source?.format === 'qmd')
  return document?.manifest.document?.format === 'slides' ? 'slides' : 'html'
}

/** The document at the canvas origin, read from `outDir` (shared/origin-document.mjs). */
export function readOriginManifestFrom(outDir) {
  return readOriginManifest(async path => {
    const file = join(outDir, path)
    return existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : null
  })
}

/** The root a page belongs to: the root its own source names, else its document's. */
export const pageRootOf = (document, page) => page?.source?.file || document.root || document.manifest.source?.root || null
