import { createHtmlDocumentFromPageInfo, type HtmlPageEntry } from './htmlLoader'
import { createSlidesDocumentFromPageInfo } from './slidesLoader'
import { createSvgDocumentLayout } from './svgLoader'
import { loadImageDocument } from './imageLoader'
import type { SvgDocument, TargetInfo } from './types'
import { documentFormatForView, documentViewKind, pagesForView, type DocumentManifest, type DocumentViewKind } from './documentFormatRouting'
import { appendToken } from '../authToken'
import { DOCUMENT_INDEX_FILE, readOriginManifest } from '../../shared/origin-document.mjs'

export { documentFormatForView, documentViewKind, pagesForView, projectInfoUrl } from './documentFormatRouting'
export type { DocumentManifest, DocumentViewKind } from './documentFormatRouting'

export interface DocumentLoadRequest {
  name: string
  basePath: string
  manifest: DocumentManifest
  targets?: TargetInfo[]
  viewKind?: DocumentViewKind
  pages?: HtmlPageEntry[]
}

export async function fetchDocumentManifest(basePath: string, signal?: AbortSignal, options: { fresh?: boolean } = {}): Promise<DocumentManifest> {
  // Carry the reader's credentials. A bare fetch sends neither the operator
  // token nor the classroom token -- the first lives in memory and the second
  // in localStorage or the page URL, and a browser attaches neither by itself.
  // Only a cookie rides automatically, so an instructor whose token is in the
  // URL was refused this file while a student whose cookie was set months ago
  // was let in: `/docs/<project>/document-manifest.json` answers 403 bare and
  // 200 with `?classroomToken=`, measured on the serving build.
  //
  // `requireClassroomDocumentAccess` already admits an instructor of a bearing
  // assignment, so this is the credential never reaching the gate rather than
  // the gate refusing them.
  const read = async (path: string) => {
    const response = await fetch(appendToken(`${basePath}${path}`), {
      signal,
      // The merge reconcile re-reads these after a rebuild; `/docs` serves them
      // `public, max-age=3600`, and a cached response would replay the
      // pre-merge page set. The ordinary open path reuses what the cache holds.
      ...(options.fresh ? { cache: 'no-store' as RequestCache } : {}),
    })
    // No index is output from before it, a published site, or a Classroom
    // reader, whose gate answers the one entitled document and nothing else.
    if (path === DOCUMENT_INDEX_FILE && [403, 404].includes(response.status)) return null
    if (!response.ok) throw new Error(`${response.status} could not load ${path} from ${basePath}`)
    return response.json()
  }
  // The document at the origin: the build's own roots from their manifests
  // (shared/origin-document.mjs).
  const manifest = await readOriginManifest(read)
  if (!manifest) throw new Error(`${basePath} has no built document: its document index lists no built root of the format that owns its build`)
  return manifest
}

export async function loadDocumentByFormat({ name, basePath, manifest, targets, viewKind, pages: requestedPages }: DocumentLoadRequest): Promise<SvgDocument> {
  const kind = viewKind || documentViewKind(manifest)
  const pages = pagesForView(requestedPages || manifest.pages, kind)
  let document: SvgDocument

  if (kind === 'html-pages') {
    document = createHtmlDocumentFromPageInfo(name, basePath, pages)
  } else if (kind === 'slides') {
    document = createSlidesDocumentFromPageInfo(name, basePath, pages)
  } else if (kind === 'image-pages') {
    document = await loadImageDocument(name, pages.map(page => `${basePath}${page.file}`), basePath)
  } else {
    let pageOffset = 0
    const layoutTargets = targets?.map(target => {
      const pageSizes = pages.slice(pageOffset, pageOffset + target.pages)
        .map(page => ({ width: page.width, height: page.height }))
      pageOffset += target.pages
      return { ...target, pageSizes }
    })
    document = createSvgDocumentLayout(name, basePath, layoutTargets)
  }

  return {
    ...document,
    format: documentFormatForView(kind, manifest.source.format),
    view: { ...manifest.view, kind },
    source: manifest.source,
    documentFormat: manifest.document.format,
    // A caller-supplied page list (a comparison pair of page-info documents)
    // is a deliberate layout, not the project's publication; the reload
    // reconcile must not replace it.
    ...(requestedPages ? { pagesOverride: true } : {}),
  }
}
