import fs from 'node:fs/promises'
import { readOriginManifestFrom } from './root-manifests.mjs'
import { resolvePublishedAssetPath } from './site-lib-asset.mjs'

/**
 * What a Classroom solution reader is shown of a project's page metadata:
 * `{ files, bytes }`, or null when it is not admitted.
 *
 * `page-info.json` is the project's page listing as the build wrote it. The
 * document manifest is the document at the origin, composed from the build's
 * per-root manifests -- a project stores no manifest of its own. Either is
 * admitted only when every page it names is HTML and, for a reader who is not
 * the course's instructor, every page is one `isAllowedPage` admits: a reader
 * entitled to one solution page is never shown a listing that names another.
 */
export async function classroomSolutionMetadata({ outputRoot, filePath, isAllowedPage, instructorIndex }) {
  let bytes
  if (filePath === 'document-manifest.json') {
    const origin = await readOriginManifestFrom(outputRoot)
    if (!origin) return null
    bytes = Buffer.from(JSON.stringify(origin))
  } else if (filePath === 'page-info.json') {
    const stored = await resolvePublishedAssetPath(outputRoot, filePath)
    if (!stored) return null
    bytes = await fs.readFile(stored)
  } else {
    return null
  }
  const metadata = JSON.parse(bytes.toString('utf8'))
  const pages = Array.isArray(metadata) ? metadata : metadata.pages
  if (!Array.isArray(pages) || !pages.length) return null
  const files = pages.map(page => page?.file)
  if (!files.every(file => typeof file === 'string' && file.endsWith('.html'))) return null
  if (!instructorIndex && !files.every(isAllowedPage)) return null
  return { files, bytes }
}
