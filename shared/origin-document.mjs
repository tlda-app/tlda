import { ownerFormatOfRoots } from './root-formats.mjs'

// A build's output describes each declared root in its own manifest,
// `documents/<root>.json`, and lists them in `documents.json`. Output from
// before the index existed has one project manifest, `document-manifest.json`.
export const DOCUMENT_INDEX_FILE = 'documents.json'
export const PROJECT_MANIFEST_FILE = 'document-manifest.json'

/**
 * The document at the canvas origin, as one manifest: the built roots of the
 * format that owns the project's build, in their declared order -- every TeX
 * target of a paper, every Markdown root of a set of notes. Every other root is
 * a column of its own. Its pages keep the order and identity they had as one
 * project manifest, which is what keeps existing annotations on their pages.
 *
 * `read(path)` reads a JSON file of the build output by its relative path and
 * returns null when there is none. Output without an index is read as its
 * project manifest. Null: nothing has been built.
 */
export async function readOriginManifest(read) {
  const index = await read(DOCUMENT_INDEX_FILE)
  if (!index) return read(PROJECT_MANIFEST_FILE)
  const documents = Array.isArray(index.documents) ? index.documents : []
  const owner = ownerFormatOfRoots({ documentRoots: documents.map(document => ({ path: document.root, format: document.format })) })
  const own = documents.filter(document => document.format === owner && document.built && document.manifest)
  if (!own.length) return null
  const manifests = await Promise.all(own.map(async document => {
    const manifest = await read(document.manifest)
    if (!manifest) throw new Error(`The document index lists ${document.root} as built, in ${document.manifest}, but that manifest is not there`)
    return manifest
  }))
  const [first] = manifests
  return {
    ...first,
    source: { ...first.source, root: own[0].root },
    pages: manifests.flatMap(manifest => manifest.pages),
    assets: [...new Set(manifests.flatMap(manifest => manifest.assets || []))],
  }
}
