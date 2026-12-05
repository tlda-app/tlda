import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { normalizeDocumentManifest } from './document-manifest.mjs'
import { buildFormatOf, normalizeDocumentRoots, rootsOutsideBuild } from '../../shared/document-roots.mjs'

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

const UNBUILT_REASON = {
  markdown: 'served from source on request',
  lean: 'served from source on request',
}

/**
 * The per-root manifests and the index for one build.
 *
 * `manifest` is the build's project manifest; `otherTexTargets` the TeX
 * documents compiled beside it; `paperSize(texBase)` the page size of a TeX
 * document's output, `{ width, height }`.
 */
export function rootManifests(project, manifest, { otherTexTargets = [], paperSize } = {}) {
  const declared = normalizeDocumentRoots(project?.documentRoots, { mainFile: project?.mainFile ?? null })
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

  const manifests = new Map()
  for (const [root, pages] of pagesByRoot) {
    manifests.set(root, normalizeDocumentManifest({ ...manifest, source: { ...manifest.source, root }, pages }))
  }
  for (const target of Array.isArray(otherTexTargets) ? otherTexTargets : []) {
    if (!target?.mainFile || !target.texBase || !(Number(target.pages) > 0) || manifests.has(target.mainFile)) continue
    const size = paperSize(target.texBase)
    manifests.set(target.mainFile, normalizeDocumentManifest({
      version: 1,
      kind: 'tlda-document',
      source: { format: 'tex', renderer: 'latex', root: target.mainFile },
      document: { format: 'paged' },
      pages: Array.from({ length: Number(target.pages) }, (_, i) => ({
        file: `${target.texBase}-page-${i + 1}.svg`, width: size.width, height: size.height,
      })),
      assets: [],
      // A TeX document built beside another format has no source mapping yet.
      sourceMapping: 'none',
      view: { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: false, searchableText: false } },
    }))
  }

  const outside = new Map(rootsOutsideBuild(project).map(root => [root.path, root.format]))
  const documents = declared.map(({ path, format }) => {
    if (path.startsWith('/') || path.split('/').includes('..')) return { root: path, format, built: false, manifest: null, reason: 'the root path leaves the project' }
    if (manifests.has(path)) return { root: path, format, built: true, manifest: rootManifestPath(path) }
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
