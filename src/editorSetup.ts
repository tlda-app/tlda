import { nearestMarkedLine } from './htmlSourceAnchors'
import { appendToken } from './authToken'
import {
  getIndicesBetween,
  react,
  sortByIndex,
} from 'tldraw'
import type { TLShapePartial, Editor, TLShape, TLShapeId, Box } from 'tldraw'
import { initialCameraBounds, liveCameraBounds } from './loaders/pageLayout'
import { PAGES_FROM } from './activeConfig'
import { fetchDocumentManifest } from './loaders/documentFormatLoader'
import { pagesForView, documentViewKind } from './loaders/documentFormatRouting'
import { getSvgText, setSvgText, svgViewBoxStore, anchorIndex, setChangeHighlights, dismissAllChanges, getPageUrl, setPageRenderHash, setBuiltPageCount } from './stores'
import { extractTextFromSvgAsync, type PageTextData } from './TextSelectionLayer'
import { setCurrentDocumentInfo, createSvgDocumentLayout, createHtmlDocumentFromPageInfo, type SvgDocument } from './svgDocumentLoader'
import { createSvgShapes, createHtmlShapes, createSlidesShapes, createImageShapes } from './loaders/createShapes'
import { loadSlidesDocument } from './loaders/slidesLoader'
import { DECK_FRAME_OUTSET } from './loaders/deckLayout'
import { isDeckWritingShape } from './loaders/deckWriting'
import { anchorShape } from './anchorCluster'
import { snapHighlighterToText, restoreHighlightsFromShapes, showSourceContextCardForShape } from './highlighterSnap'
import { snapHtmlHighlightToText } from './htmlSelection'
import { BESIDE_PAPER_ROLE, placeBesidePaper } from './loaders/besidePaper'
import type { HtmlPageEntry } from './loaders/htmlLoader'
import { compareColumnRightEdge, watchBesidePaper } from './besidePaperRestack'
import { checkLeanLinks, installLeanLinks } from './leanLinks'

const leanLinksInstalled = new WeakSet<Editor>()
// A source line's file as the snap records it can be the server's own path
// (`…/<project>/source/<path>`); the source route takes the project path.
async function readProjectSource(project: string, file: string) {
  const root = `/${project}/source/`
  const relative = file.includes(root) ? file.slice(file.lastIndexOf(root) + root.length) : file
  const res = await fetch(`/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(relative)}`)
  if (!res.ok) throw new Error(`${project}:${file} answered HTTP ${res.status}`)
  return res.text()
}
import { yankHighlightSource } from './highlightYank'
import { log } from './logger'
import { processHighlightFeedback } from './highlightFeedback'
import { processRibbonHighlight, isInRibbonZone, clearLineYIndexCache, remapRibbonSegments, initRibbon, setupRibbonEraser } from './ribbonInteraction'
import { showTranscriptionToast } from './transcriptionToast'
import { captureSnapshot } from './snapshotStore'
import { diffWords, extractFlatWords } from './wordDiff'
import { getViewerId } from './useYjsSync'
import { htmlPageReloadUrl } from './html-page-navigation-helpers'
import { watchHtmlPageReload, remapOnLateHtmlLoad, cancelHtmlReloadWatches, type HtmlReloadWatch } from './htmlReloadWatch'
import { reloadVisibleFirst } from './reloadVisibleFirst'
import { FORMATS_WITH_OWN_PAGE_INFO, HTML_PAGE_FORMATS } from '../shared/document-formats.mjs'
import { captureDeckClusterAnchorPositions, resolveAnnotationSourceAnchor, type AnnotationSourceAnchor } from './annotationSourceAnchor'
import { fetchCachedSvgPage } from './pageSvgCache'
import {
  getVisibilityMode, subscribeVisibility,
  isDraft, subscribeDrafts, addDraft, getDraftHovering, subscribeDraftHovering, isDraftMode,
} from './annotationVisibility'
// getRole import removed (unused)
import { cleanupHtmlShapeData } from './shapes/HtmlPageShape'
import { SPATIAL_MAP_ZOOM_STEPS } from './spatialDocumentWorld'
import {
  deckReloadNowMs,
  deckReloadWallMs,
  emitDeckReloadTelemetry,
  findIframeByToken,
  readRenderedDeckIdentity,
  type DeckReloadPut,
  type DeckReloadTrigger,
} from './deckReloadTelemetry'

export type ReloadResult = {
  failedPages: number[]
  remapResult?: { failed: number; total: number }
  /** The page layout was reconciled from the published manifest. */
  layoutChanged?: boolean
  /** URL swaps applied, for reload telemetry (shape id plus reload token). */
  puts?: DeckReloadPut[]
  /** Count of iframe shapes whose URL was swapped. */
  refreshed?: number
  /** Monotonic time right after the URL swaps landed in the store. */
  tPuts?: number | null
}

type AnnotationMeta = {
  sourceAnchor?: AnnotationSourceAnchor
  clusterId?: string
  anchorCanvasX?: number
  anchorCanvasY?: number
}

/**
 * Move a note that arrived beside its page onto its anchored line, once the
 * page has drawn that line: y = line - 100, as the remap places notes. Then it
 * is an ordinary anchored note, which the remap keeps there after rebuilds.
 */
async function placeNoteOnAnchor(editor: Editor, shapeId: TLShape['id']) {
  const started = Date.now()
  let foundAt = 0
  // Kept on the line while the page settles -- figures load after the text and
  // each one moves the line down -- then left to the reader.
  while (!editor.isDisposed && Date.now() - started < 30_000 && (!foundAt || Date.now() - foundAt < 15_000)) {
    const shape = editor.getShape(shapeId)
    const anchor = (shape?.meta as any)?.sourceAnchor
    if (!shape || !anchor || !(shape.meta as any)?.placeOnAnchor) return
    // The rendered page's own source-line markers, as a card is placed: the
    // nearest line the page marks, since a marker sits on a paragraph's first line.
    const page = anchor.shapeId ? editor.getShape(anchor.shapeId) as any : null
    const bounds = page ? editor.getShapePageBounds(page.id) : null
    const at = page && bounds ? nearestMarkedLine(page, bounds, Number(anchor.line), anchor.file) : null
    if (at) {
      if (!foundAt) foundAt = Date.now()
      // An open note sits 100 above its line, as the remap places notes; a dot
      // (a tag) sits on the line itself.
      const shapeProps = shape.props as { collapsed?: boolean; w?: number } | undefined
      const y = shapeProps?.collapsed ? at.canvasY + 6 : at.canvasY - 100
      const nextX = typeof at.slideRight === 'number' && typeof at.slideLeft === 'number' && bounds
        ? (shape.x < bounds.x ? at.slideLeft - (shapeProps?.w || 450) - 20 : at.slideRight + 10)
        : shape.x
      if (Math.abs(shape.y - y) > 1 || Math.abs(shape.x - nextX) > 1) {
        editor.updateShape({ id: shape.id, type: shape.type, x: nextX, y })
      }
    }
    await new Promise(r => setTimeout(r, 500))
  }
  const shape = editor.getShape(shapeId)
  if (foundAt && shape) editor.updateShape({ id: shape.id, type: shape.type, meta: { ...shape.meta, placeOnAnchor: false } })
}

/** Notes still waiting to be placed when the document opens: they arrived while it was closed. */
function placePendingNotes(editor: Editor) {
  for (const shape of editor.getCurrentPageShapes()) {
    if ((shape.type as string) === 'math-note' && (shape.meta as any)?.placeOnAnchor) void placeNoteOnAnchor(editor, shape.id)
  }
}

/**
 * Remap annotations with source anchors to their new positions
 * Called after document SVGs are loaded/updated
 */
export async function remapAnnotations(
  editor: Editor,
  document: SvgDocument,
  skippedDeckClusters?: ReadonlySet<string>,
): Promise<{ failed: number; total: number }> {
  const allShapes = editor.getCurrentPageShapes()

  // Find shapes with source anchors. Exclude understanding-line shapes —
  // they have their own remap path (remapUnderstandingLines).
  const anchored = allShapes.filter(shape => {
    if ((shape.type as string) === 'understanding-line') return false
    const meta = shape.meta as { sourceAnchor?: AnnotationSourceAnchor }
    return !!meta?.sourceAnchor && meta.sourceAnchor.anchored !== false
  })

  if (anchored.length === 0) return { failed: 0, total: 0 }

  console.log(`[Anchor] Remapping ${anchored.length} anchored annotations...`)

  // Group by clusterId — clustered shapes move as a unit (same delta),
  // solo shapes (math notes) position directly from the anchor.
  const clusters = new Map<string, TLShape[]>()
  const solo: TLShape[] = []

  for (const shape of anchored) {
    const cid = (shape.meta as AnnotationMeta).clusterId
    if (cid) {
      if (!clusters.has(cid)) clusters.set(cid, [])
      clusters.get(cid)!.push(shape)
    } else {
      solo.push(shape)
    }
  }

  const updates: TLShapePartial[] = []

  // Solo shapes (math notes): resolve anchor, update Y only.
  // Synctex x varies between builds (nearby-line fallback, display-math offsets), causing
  // horizontal drift that is confusing and not meaningful for note placement.
  for (const shape of solo) {
    const anchor = (shape.meta as AnnotationMeta).sourceAnchor
    if (!anchor) continue
    try {
      const resolved = await resolveAnnotationSourceAnchor(editor, document, anchor)
      if (!resolved) continue
      if (!resolved.anchored) {
        updates.push({
          id: shape.id,
          type: shape.type,
          meta: {
            ...shape.meta,
            sourceAnchor: resolved,
          },
        })
        continue
      }

      const newY = resolved.canvasY - 100
      const dy = Math.abs(shape.y - newY)
      if (dy > 1) {
        updates.push({
          id: shape.id,
          type: shape.type,
          x: shape.x,
          y: newY,
        })
      }
    } catch (e) {
      console.warn(`[Anchor] Error resolving anchor:`, e)
    }
  }

  // Clustered shapes: resolve anchor once, compute delta, apply to all
  for (const [cid, shapes] of clusters) {
    if (skippedDeckClusters?.has(cid)) continue
    const firstMeta = shapes[0].meta as AnnotationMeta
    const anchor = firstMeta.sourceAnchor
    const oldAnchorX = firstMeta.anchorCanvasX
    const oldAnchorY = firstMeta.anchorCanvasY

    if (!anchor) continue
    if (oldAnchorX == null || oldAnchorY == null) continue

    try {
      const resolved = await resolveAnnotationSourceAnchor(editor, document, anchor)
      if (!resolved) continue
      if (!resolved.anchored) {
        for (const shape of shapes) {
          updates.push({
            id: shape.id,
            type: shape.type,
            meta: {
              ...shape.meta,
              sourceAnchor: resolved,
            },
          })
        }
        continue
      }

      // Y only, for the same reason the solo path above holds x: synctex x
      // varies between builds (nearby-line fallback, display-math offsets), so
      // a horizontal delta is measurement noise rather than content that moved.
      // Applying it walked highlights off the words they were drawn on with
      // every refresh. Page geometry is fixed within a build target, so there is
      // no horizontal reflow for the cluster path to follow.
      const deltaY = resolved.canvasY - oldAnchorY

      if (Math.abs(deltaY) < 1) continue

      for (const shape of shapes) {
        updates.push({
          id: shape.id,
          type: shape.type,
          x: shape.x,
          y: shape.y + deltaY,
          meta: {
            ...shape.meta,
            anchorCanvasX: oldAnchorX,
            anchorCanvasY: resolved.canvasY,
          },
        })
      }

      console.log(`[Anchor] Cluster ${cid}: ${shapes.length} shapes moved by (0, ${deltaY.toFixed(1)})`)
    } catch (e) {
      console.warn(`[Anchor] Error resolving cluster anchor:`, e)
    }
  }

  if (updates.length > 0) {
    console.log(`[Anchor] Applying ${updates.length} position updates`)
    editor.updateShapes(updates)
  }

  const total = anchored.length
  const failed = total - updates.length
  return { failed: Math.max(0, failed), total }
}

/** Diff old vs new page text using shared word-level diff. */
function diffTextLines(
  oldData: PageTextData,
  newData: PageTextData,
): { y: number; height: number }[] {
  return diffWords(extractFlatWords(oldData.lines), newData.lines)
}

/** Short build hash currently in the doc-version sentinel (the Built version), or null. */
function currentBuiltHash(editor?: Editor | null): string | null {
  const ed = editor || (window as any).__tldraw_editor__
  if (!ed) return null
  const s = ed.store.get('shape:doc-version--sentinel' as TLShapeId)
  const h = (s as any)?.props?.commitHash
  return h && h !== 'unknown' ? String(h).slice(0, 7) : null
}

/** Record that a page shape now shows the pixels from the current build. */
function stampRenderHash(shapeId: string, editor?: Editor | null) {
  const h = currentBuiltHash(editor)
  if (h) setPageRenderHash(shapeId, h)
}

/** Process a single fetched SVG page: parse viewBox, index anchors, push to store. */
function processPage(
  page: SvgDocument['pages'][number],
  svgText: string,
) {
  const parser = new DOMParser()
  const svgDoc = parser.parseFromString(svgText, 'image/svg+xml')
  const svgEl = svgDoc.querySelector('svg')
  if (svgEl) {
    const vb = svgEl.getAttribute('viewBox')
    if (vb) {
      const parts = vb.split(/\s+/).map(Number)
      if (parts.length === 4) {
        svgViewBoxStore.set(page.shapeId, { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] })
      }
    }
  }
  const views = svgDoc.querySelectorAll('view')
  for (const view of views) {
    const id = view.getAttribute('id')
    if (id) {
      anchorIndex.set(id, {
        pageShapeId: page.shapeId,
        viewBox: view.getAttribute('viewBox') || undefined,
      })
    }
  }

  // Populate reactive SVG text store — triggers component re-render immediately
  setSvgText(page.shapeId, svgText)
  stampRenderHash(page.shapeId)

  return svgDoc
}

/**
 * Index the hyperref <view> anchors of every page whose SVG has not been read.
 *
 * Only pages visible at load are fetched up front; the rest load as they near
 * the viewport. A citation or cross-reference names its destination by a
 * dvisvgm <view> id on the target page, so until that page is read the link
 * cannot resolve. This reads the anchors only: it does not render the pages.
 */
export async function indexUnloadedPageAnchors(editor: Editor, document: SvgDocument): Promise<void> {
  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  const buildHash = currentBuiltHash(editor)
  const sentinel = editor.store.get('shape:doc-version--sentinel' as TLShapeId) as
    | { props?: { buildReadyAt?: number } }
    | undefined
  const indexed = new Set([...anchorIndex.values()].map(entry => entry.pageShapeId))
  await Promise.all(document.pages.map(async (page, index) => {
    if (indexed.has(page.shapeId)) return
    const pageBasePath = page.targetBasePath || basePath
    const url = getPageUrl(index) || `${pageBasePath}page-${page.pageInTarget || (index + 1)}.svg`
    const svgText = getSvgText(page.shapeId)
      ?? await fetchCachedSvgPage(url, buildHash, { cold: true, buildReadyAt: sentinel?.props?.buildReadyAt })
    if (svgText === null) return
    const svgDoc = new DOMParser().parseFromString(svgText, 'image/svg+xml')
    // A <view> is placed against its page's viewBox; without it a link lands
    // at the top of the page rather than at its destination.
    const pageViewBox = svgDoc.documentElement.getAttribute('viewBox')?.split(/\s+/).map(Number)
    if (!svgViewBoxStore.has(page.shapeId) && pageViewBox?.length === 4 && pageViewBox.every(Number.isFinite)) {
      svgViewBoxStore.set(page.shapeId, { minX: pageViewBox[0], minY: pageViewBox[1], width: pageViewBox[2], height: pageViewBox[3] })
    }
    for (const view of svgDoc.querySelectorAll('view')) {
      const id = view.getAttribute('id')
      if (id && !anchorIndex.has(id)) anchorIndex.set(id, { pageShapeId: page.shapeId, viewBox: view.getAttribute('viewBox') || undefined })
    }
  }))
}

/** Fetch a single SVG page, process it immediately, return parsed doc for text extraction. */
async function fetchPage(
  page: SvgDocument['pages'][number],
  basePath: string,
  index: number,
  buildHash?: string | null,
  buildReadyAt?: number,
): Promise<{ index: number; svgDoc: Document } | null> {
  const pageBasePath = page.targetBasePath || basePath
  const pageNum = page.pageInTarget || (index + 1)
  const url = getPageUrl(index) || `${pageBasePath}page-${pageNum}.svg`
  const svgText = await fetchCachedSvgPage(url, buildHash, { cold: true, buildReadyAt })
  if (svgText === null) return null
  const svgDoc = processPage(page, svgText)
  return { index, svgDoc }
}

function pageFetchOrder(pages: SvgDocument['pages'], viewTop: number, viewBottom: number) {
  const priorityIndices: number[] = []
  const deferredIndices: number[] = []
  for (let i = 0; i < pages.length; i++) {
    const b = pages[i].bounds
    const pageBottom = b.y + b.height
    if (b.y < viewBottom && pageBottom > viewTop) {
      priorityIndices.push(i)
    } else {
      deferredIndices.push(i)
    }
  }
  const focusY = (viewTop + viewBottom) / 2
  const distanceToFocus = (index: number) => {
    const b = pages[index].bounds
    return Math.abs((b.y + b.height / 2) - focusY)
  }
  deferredIndices.sort((a, b) => distanceToFocus(a) - distanceToFocus(b))
  return { priorityIndices, deferredIndices }
}

/**
 * Fetch SVG pages with viewport-priority loading.
 * Pages visible on initial load are fetched first for fast first-paint,
 * Deferred pages are fetched only when they enter the viewport.
 */
export async function fetchSvgPagesAsync(
  editor: Editor,
  document: SvgDocument,
) {
  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  const pages = document.pages
  // At load, the laid-out page set is the build's page set.
  setBuiltPageCount(pages.length)

  const vp = editor.getViewportScreenBounds()
  const cam = editor.getCamera()
  const viewHeight = vp.h / cam.z
  const viewTop = -cam.y
  const viewBottom = viewTop + viewHeight

  const { priorityIndices, deferredIndices } = pageFetchOrder(pages, viewTop, viewBottom)
  const buildHash = currentBuiltHash(editor)
  const sentinel = editor.store.get('shape:doc-version--sentinel' as TLShapeId) as
    | { props?: { buildReadyAt?: number } }
    | undefined
  const buildReadyAt = sentinel?.props?.buildReadyAt

  console.log(`[FetchAsync] Loading ${pages.length} pages (${priorityIndices.length} priority, ${deferredIndices.length} deferred)`)

  // Phase 1: fetch priority pages — visible content appears ASAP
  const svgDocs: Array<{ index: number; svgDoc: Document }> = []
  const priorityResults = await Promise.all(
    priorityIndices.map(i => fetchPage(pages[i], basePath, i, buildHash, buildReadyAt))
  )
  for (const r of priorityResults) {
    if (r) svgDocs.push(r)
  }

  console.log(`[FetchAsync] ${svgDocs.length} priority pages rendered`)

  console.log(`[FetchAsync] ${svgDocs.length}/${pages.length} pages rendered (${anchorIndex.size} hyperref anchors)`)

  // Defer text extraction to idle time — not needed for visual rendering,
  // only for text selection overlay. Process in page order.
  svgDocs.sort((a, b) => a.index - b.index)
  for (const { index, svgDoc } of svgDocs) {
    await new Promise(r => requestAnimationFrame(r))
    pages[index].textData = await extractTextFromSvgAsync(svgDoc)
  }

  console.log(`[FetchAsync] Text extraction complete for ${svgDocs.length} pages`)
}

// Generation counter for reloadPages — prevents interleaved concurrent reloads
let reloadGeneration = 0

// Per-editor stale-request guard for the html layout reconcile. The SVG path's
// module-wide counter must not let one document's reload cancel another's
// publication reconcile, so this counts operations per editor instead.
const htmlLayoutGeneration = new WeakMap<Editor, number>()

type HtmlPageShapeRecord = {
  id: TLShapeId
  typeName: 'shape'
  type: 'html-page'
  props: {
    url?: string
    w?: number
    h?: number
    source?: string
  }
  meta?: {
    temporaryMarkdownColumn?: boolean
    spatialWorldDocument?: boolean
    materializedDoc?: string
  }
}

function isHtmlPageShapeRecord(record: unknown): record is HtmlPageShapeRecord {
  if (!record || typeof record !== 'object') return false
  const candidate = record as { typeName?: unknown; type?: unknown; props?: unknown }
  return candidate.typeName === 'shape' && candidate.type === 'html-page' && !!candidate.props && typeof candidate.props === 'object'
}

async function reloadHtmlPages(editor: Editor, document: SvgDocument, requestReload: (shapeId: string, url: string, sourceUrl: string) => void, isCurrent?: () => boolean | void, skippedDeckClusters?: ReadonlySet<string>): Promise<ReloadResult> {
  const timestamp = Date.now()

  const pageShapeIds = new Set(document.pages.map(page => page.shapeId))
  const reloads: Promise<void>[] = []
  const watches: HtmlReloadWatch[] = []
  const puts: DeckReloadPut[] = []
  let refreshed = 0
  const records: unknown[] = editor.store.allRecords()
  const due: Array<{ shape: { id: TLShapeId }; currentUrl: string }> = []
  for (const record of records) {
    if (!isHtmlPageShapeRecord(record)) continue
    const shape = record
    // This project's other documents on the canvas -- a Markdown column, or a
    // TeX document built beside a deck -- refresh with the build that rebuilt them.
    const isCurrentProjectPreview =
      (shape.meta?.temporaryMarkdownColumn === true || shape.meta?.spatialWorldDocument === true) &&
      shape.meta?.materializedDoc === document.name
    const isWritingView = isDeckWritingShape(shape) && pageShapeIds.has(shape.meta.canonicalDeckShapeId as TLShapeId)
    if (!pageShapeIds.has(shape.id) && !isCurrentProjectPreview && !isWritingView) continue
    const currentUrl = shape.props.url
    if (!currentUrl) continue
    due.push({ shape, currentUrl })
  }
  // On-screen frames first (reloadVisibleFirst.ts). Measured on r45-deck-copy:
  // the visible deck's new slide appeared 2.4-5.0 s after its reload began,
  // while the hidden writing frame loaded beside it.
  const view = editor.getViewportPageBounds()
  const onScreen = (id: TLShapeId) => {
    const bounds = editor.getShapePageBounds(id)
    return !bounds || bounds.collides(view)
  }
  const put = ({ shape, currentUrl }: { shape: { id: TLShapeId }; currentUrl: string }) => {
    // Subscribe to the document we are about to request, BEFORE requesting it.
    // Both halves matter: after the mutation the load can fire unobserved, and
    // keying on the url is what stops an earlier navigation's load from
    // satisfying this wait.
    const nextUrl = htmlPageReloadUrl(currentUrl, timestamp)
    const watch = watchHtmlPageReload(shape.id, nextUrl)
    watches.push(watch)
    reloads.push(watch.bounded)
    // A reload belongs to this viewer. A nonce in the shared shape makes
    // every observer, including a reader tool, reload everybody's frames.
    requestReload(shape.id, nextUrl, currentUrl)
    puts.push({ shapeId: shape.id, token: nextUrl.match(/_tldaReload=(\d+)/)?.[1] ?? null })
    refreshed += 1
  }
  await reloadVisibleFirst(due, {
    onScreen: entry => onScreen(entry.shape.id),
    put: entry => { put(entry); return watches[watches.length - 1] },
    settled: watch => watch.bounded,
    stillWanted: () => !editor.isDisposed && isCurrent?.() !== false,
  })
  const tPuts = deckReloadNowMs()

  console.log(`[Reload] Refreshed ${refreshed} html-page iframe(s)`)

  // Tie THIS reload's waits to the editor's own lifetime. Shape-deletion cleanup
  // is not enough: an editor can be torn down without its shapes being removed
  // one by one, and then a frame that never loads leaves its wait outstanding
  // for ever. Cancelling the watch objects rather than everything under a shape
  // id is deliberate — a second editor may hold its own wait on the same shape.
  const cancelWatches = () => cancelHtmlReloadWatches(watches)
  editor.disposables.add(cancelWatches)
  const releaseCancel = () => { editor.disposables.delete(cancelWatches) }

  if (reloads.length > 0) await Promise.allSettled(reloads)

  // The editor can go during the bound. The late continuation is guarded, but
  // this first remap runs before any of that, so it needs the same check.
  if (editor.isDisposed || isCurrent?.() === false) {
    cancelWatches()
    releaseCancel()
    return { failedPages: [], puts, refreshed, tPuts }
  }

  const remapResult = await remapAnnotations(editor, document, skippedDeckClusters)
  // Any frame that had not loaded by the bound still gets its remap when it
  // does. Deliberately not awaited: the reload result should not wait on a
  // document that may never arrive.
  const late = remapOnLateHtmlLoad(
    watches,
    () => { void remapAnnotations(editor, document, skippedDeckClusters) },
    () => !editor.isDisposed && isCurrent?.() !== false,
  )
  // Stop holding the editor's disposable once every wait has settled, so a long
  // session does not accumulate one per reload.
  void Promise.allSettled(late).then(releaseCancel)
  return { failedPages: [], remapResult, puts, refreshed, tPuts }
}

/**
 * Rebuild an html/book document's page layout from the published manifest and
 * reconcile the surviving page shapes against it.
 *
 * A rebuild can change the page set or its order, and this path is the only
 * place that notices: the mount-time and post-hydration sweeps ran against the
 * layout of their moment, and `reloadHtmlPages` below only swaps the URLs the
 * existing shapes already carry. Navigation resolves served page numbers
 * through `document.pages`, so a rebuild that inserts or reorders pages would
 * leave every click after the change pointing at the previous binding.
 *
 * The manifest is re-read with the fresh option because a cached response
 * would replay the pre-rebuild page set. The layout is rebuilt through the
 * same loader the mount uses, `document.pages` is mutated in place so every
 * direct reader sees the new set, and the existing `createHtmlShapes`
 * reconciles survivors, creates the new pages and deletes the stale ones.
 * Reconciliation is unconditional — that function is idempotent and compares
 * every field the loader consumes, including source, page identity and
 * metadata, which a cheaper URL-and-bounds check would miss. Returns whether
 * an applicable layout was reconciled.
 */
async function reconcileHtmlPageLayout(editor: Editor, document: SvgDocument, gen: number): Promise<boolean> {
  // Deliberate override layouts are not the publication: a comparison reader
  // holds two pages built from page-info pairs (`pagesOverride`), and the
  // classroom surfaces build their own documents outright (no `view`).
  // Replacing either with the project's full manifest would destroy the
  // contract it was loaded under.
  if (document.pagesOverride || document.view?.kind !== 'html-pages') return false
  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  const manifest = await fetchDocumentManifest(basePath, undefined, { fresh: true })
  // A reload superseded while this fetch was in flight must not mutate the
  // layout afterwards: the newer reload owns the truth.
  if (editor.isDisposed || htmlLayoutGeneration.get(editor) !== gen) return false
  const pages = pagesForView(manifest.pages, documentViewKind(manifest))
  if (pages.length === 0) {
    // Refuse visibly through the reload path; keeping a stale binding on
    // screen with nothing said is the failure this repair exists to end.
    throw new Error(`the published manifest for ${document.name} carries no pages; refusing to reconcile the page layout`)
  }
  const fresh = createHtmlDocumentFromPageInfo(document.name, basePath, pages)
  const previousCount = document.pages.length
  document.pages.length = 0
  document.pages.push(...fresh.pages)
  document.slideInfo = fresh.slideInfo
  createHtmlShapes(editor, document)
  console.log(`[Reload] Page layout reconciled from the manifest (${previousCount} → ${fresh.pages.length}); book page shapes refreshed`)
  return true
}

/**
 * Markdown parts (notes/scratch) attached to a project whose own document has
 * no page-info.json — e.g. a LaTeX project's scratch columns. They render
 * through the exact same markdown renderer and html-page shape machinery as a
 * markdown project's own columns, on their own TLDraw page — separate from
 * this document's SVG pages, which createSvgShapes owns exclusively. Best-
 * effort and self-correcting: a project with no parts yet just 404s and no-ops.
 *
 * Only for a format whose page-info.json IS the parts listing. A format that
 * owns its own page-info has its DOCUMENT'S pages in that file, and reading
 * those as parts renders the whole document a second time — which is what a
 * slides deck got, stacked on the real deck and eating every click in it. The
 * check lives here rather than at the call sites so a third caller can't miss
 * it.
 */
async function refreshSvgProjectParts(editor: Editor, document: SvgDocument) {
  if (document.format && FORMATS_WITH_OWN_PAGE_INFO.has(document.format)) return
  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  // Distinct namespace from the main document's own page/shape ids — the
  // main document already owns `${name}-page-N`; parts must never collide
  // with that, and must never land on the main document's default TLDraw
  // page (reuseDefaultPage: false).
  const partsName = `${document.name}--parts`
  try {
    const res = await fetch(`${basePath}page-info.json?t=${Date.now()}`)
    if (!res.ok) return
    const pageInfos: HtmlPageEntry[] = await res.json()
    if (!Array.isArray(pageInfos)) return
    const unindexed = pageInfos.filter(part => part.tldaRole === BESIDE_PAPER_ROLE && !part.paperLeanEntries)
    if (unindexed.length) {
      // A published column can predate entry metadata. The live parts route
      // reads those same generated sections and reports the anchors they hold.
      const parts = await fetch(appendToken(`/api/projects/${encodeURIComponent(document.name)}/parts`))
      if (parts.ok) {
        const entries: HtmlPageEntry[] = await parts.json()
        for (const part of unindexed) part.paperLeanEntries = entries.find(entry => entry.file === part.file)?.paperLeanEntries
      }
    }
    const partsDoc = createHtmlDocumentFromPageInfo(partsName, basePath, pageInfos, { reuseDefaultPage: false })
    // The paper's Lean is read beside the paper, on the paper's own page.
    const paperShape = document.pages[0] ? editor.getShape(document.pages[0].shapeId) : undefined
    partsDoc.pages = placeBesidePaper(partsDoc.pages, document.pages, paperShape ? String(paperShape.parentId) : null, {
      compareColumnRight: compareColumnRightEdge(editor),
    })
    document.partPages = partsDoc.pages
    createHtmlShapes(editor, { ...document, name: partsName, pages: partsDoc.pages, format: 'html' }, { reuseDefaultPage: false })
    watchBesidePaper(editor, partsDoc.pages, document.pages, document.name)
    // A paper or Lean end that no longer reads as it did lapses its pair.
    void checkLeanLinks(editor, file => readProjectSource(document.name, file))
  } catch (e) {
    console.warn('[Parts] refresh failed:', (e as Error).message)
  }
}

/**
 * Re-fetch SVG pages and hot-swap their TLDraw assets.
 * Called when a reload signal arrives from the MCP server after a rebuild.
 */
/**
 * Bring the slide shapes into line with the layout the build just produced.
 *
 * A rebuild can change deck dimensions without changing the slide count. Read
 * fresh page-info on every completed build; createSlidesShapes only writes the
 * store when count, bounds, dimensions, or URLs actually changed. The layout
 * object is mutated in place so every later reader, including the URL swap
 * immediately after, sees the new page set.
 */
async function reconcileSlideLayout(editor: Editor, document: SvgDocument, beforeReplacement?: () => boolean | void): Promise<void> {
  try {
    const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
    const fresh = await loadSlidesDocument(document.name, basePath)
    if (editor.isDisposed || beforeReplacement?.() === false) return
    if (fresh.pages.length <= 0) return
    const previousCount = document.pages.length
    document.pages.length = 0
    document.pages.push(...fresh.pages)
    document.slideInfo = fresh.slideInfo
    // Navigation bounds itself by deckLayout.rects.length: without this, a
    // rebuild that adds slides strands a held tab at the old last slide.
    document.deckLayout = fresh.deckLayout
    createSlidesShapes(editor, document)
    console.log(`[Reload] Slide layout refreshed (${previousCount} \u2192 ${fresh.pages.length}); reconciled slide shapes`)
  } catch (e) {
    // A failed reconcile must not stop the content swap below: updated slides
    // beat no update at all.
    console.warn('[Reload] slide-count reconcile failed:', (e as Error).message)
  }
}

export async function reloadPages(
  editor: Editor,
  document: SvgDocument,
  pageNumbers: number[] | null, // null = all pages
  telemetry?: DeckReloadTrigger,
  beforeHtmlReplacement?: () => boolean | void,
  requestHtmlReload?: (shapeId: string, url: string, sourceUrl: string) => void,
): Promise<ReloadResult> {
  // A deck's pages are iframes too, so it reloads the same way: swap each
  // shape's URL and let the iframe re-fetch. document-formats.mjs keeps `slides`
  // out of HTML_PAGE_FORMATS deliberately — that set also answers "does this
  // have synctex" and "is the source line-addressed", and a deck answers no to
  // both — so the routing says `slides` here rather than widening the set.
  //
  // The reason given there for slides taking "its own reload path" is that a
  // deck is addressed by slide coordinates. That is true of the shapes and not
  // of the reloader: htmlPageReloadUrl parses the query and only SETS
  // _tldaReload, so _tldaH and _tldaV survive untouched. Its own path had become
  // window.location.reload(), which is what this replaces. Skip: "the deck
  // updates... it changes. The page doesn't refresh. The same kind of experience
  // that we have editing tex."
  if (document.format === 'slides') {
    // A rebuild can change the number of slides, and the iframe reloader cannot
    // help with that: it walks the shapes that already exist and swaps their
    // URLs, so a deck that grew would show its old slides updated and never
    // produce the new one. The old window.location.reload() got this right by
    // accident — it rebuilt every shape from fresh page-info — so replacing it
    // without this would have traded a working case for a broken one.
    //
    // Skip: "if the number changes and you're off the end, you'll get blanked
    // out or something, or it'll grow." Growing is what this serves. Being off
    // the end after a shrink is the case he waved off, and it needs nothing:
    // createSlidesShapes drops the stale shapes, the camera stays where it is,
    // and he steps back. No clamping and no hint, as he asked.
    //
    // Same shape as the count refresh the SVG path does below, and for the same
    // reason.
    const previousCount = document.pages.length
    const skippedDeckClusters = await captureDeckClusterAnchorPositions(editor, document)
    await reconcileSlideLayout(editor, document, beforeHtmlReplacement)
    if (beforeHtmlReplacement?.() === false) return { failedPages: [] }
    if (!requestHtmlReload) throw new Error('No local HTML reload handler is mounted')
    const result = await reloadHtmlPages(editor, document, requestHtmlReload, beforeHtmlReplacement, skippedDeckClusters)
    if (telemetry) {
      try {
        const puts = result.puts ?? []
        emitDeckReloadTelemetry({
          trigger: telemetry,
          previousCount,
          freshCount: document.pages.length,
          puts,
          refreshed: result.refreshed ?? 0,
          rendered: puts.map(p =>
            readRenderedDeckIdentity(findIframeByToken(p.token), p.shapeId),
          ),
          tPuts: result.tPuts ?? null,
          tSettled: deckReloadNowMs(),
          wallSettled: deckReloadWallMs(),
          outcome: (result.refreshed ?? 0) === 0 ? 'no-shapes' : 'ok',
          error: null,
        })
      } catch {
        // Telemetry must never throw into reload code.
      }
    }
    return result
  }
  if (HTML_PAGE_FORMATS.has(document.format || '')) {
    const gen = (htmlLayoutGeneration.get(editor) ?? 0) + 1
    htmlLayoutGeneration.set(editor, gen)
    const skippedDeckClusters = await captureDeckClusterAnchorPositions(editor, document)
    const reconciled = await reconcileHtmlPageLayout(editor, document, gen)
    if (editor.isDisposed || htmlLayoutGeneration.get(editor) !== gen) return { failedPages: [] }
    if (beforeHtmlReplacement?.() === false) return { failedPages: [] }
    if (!requestHtmlReload) throw new Error('No local HTML reload handler is mounted')
    const result = await reloadHtmlPages(editor, document, requestHtmlReload, beforeHtmlReplacement, skippedDeckClusters)
    return reconciled ? { ...result, layoutChanged: true } : result
  }

  // Markdown parts attached to this project — independent of whatever this
  // document's own reload does below (own try/catch, never blocks it).
  void refreshSvgProjectParts(editor, document)

  // Hot-reload is LaTeX-specific (re-fetch SVGs after rebuild)
  if (document.format === 'png') return { failedPages: [] }

  const gen = ++reloadGeneration

  // On a full reload the page COUNT may have changed — e.g. the author added an
  // \input section and the doc grew. reloadPages was handed the layout captured
  // at mount; without refreshing it, shapes for the new pages are never created
  // and the viewer wedges on the stale layout (showing the last old page on
  // repeat). Re-fetch the count and, if it changed, rebuild the layout and
  // reconcile the page shapes (create new, drop removed) before fetching SVGs.
  //
  // This used to also test `format !== 'slides'`. A deck now returns above, at
  // the iframe reloader, so that test could never be false and is gone rather
  // than left as decoration.
  if (pageNumbers === null) {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(document.name)}`)
      if (res.ok) {
        const cfg = await res.json()
        const newCount: number = cfg.pages ?? document.pages.length
        if (newCount > 0) setBuiltPageCount(newCount)
        if (newCount > 0 && newCount !== document.pages.length) {
          const docBasePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
          const targets = cfg.targets?.map((t: any) => ({
            name: t.texBase,
            title: String(t.texBase).replace(/_/g, ' '),
            pages: t.pages,
            basePath: docBasePath,
          }))
          const fresh = createSvgDocumentLayout(document.name, docBasePath, targets)
          // Mutate the live layout object in place so every reader — this reload,
          // remapAnnotations below, and future reloads — sees the new page set.
          document.pages.length = 0
          document.pages.push(...fresh.pages)
          document.targets = fresh.targets
          createSvgShapes(editor, document)
          // Keep the synctex/anchoring snapshot in step with the new page set.
          setCurrentDocumentInfo({
            name: document.name,
            format: document.format,
            pages: document.pages.map(p => ({
              bounds: { x: p.bounds.x, y: p.bounds.y, width: p.bounds.width, height: p.bounds.height },
              width: p.width,
              height: p.height,
            })),
            deckLayout: document.deckLayout,
            slideInfo: document.slideInfo,
          })
          console.log(`[Reload] Page count changed (→ ${newCount}); rebuilt layout and reconciled page shapes`)
        }
      }
    } catch (e) {
      console.warn('[Reload] page-count refresh failed:', (e as Error).message)
    }
  }

  const basePath = document.basePath || `${import.meta.env.BASE_URL || '/'}docs/${document.name}/`
  const pages = document.pages
  let indices: number[]
  if (pageNumbers) {
    indices = pageNumbers.map(n => n - 1).filter(i => i >= 0 && i < pages.length)
  } else {
    // Full reload — only fetch pages in/near the viewport
    const vp = editor.getViewportScreenBounds()
    const cam = editor.getCamera()
    const viewTop = -cam.y
    const viewBottom = viewTop + vp.h / cam.z
    const bufferH = pages[0]?.bounds.height ?? 1035
    indices = []
    for (let i = 0; i < pages.length; i++) {
      const b = pages[i].bounds
      if (b.y + b.height > viewTop - bufferH * 2 && b.y < viewBottom + bufferH * 2) {
        indices.push(i)
      }
    }
  }

  if (indices.length === 0) return { failedPages: [] }

  console.log(`[Reload] Fetching ${indices.length} page(s): ${indices.map(i => i + 1).join(', ')}`)

  const timestamp = Date.now()

  // Fetch SVGs in parallel with cache-bust
  const results = await Promise.all(
    indices.map(async (i) => {
      const page = pages[i]
      const storedUrl = getPageUrl(i)
      const pageBasePath = page.targetBasePath || basePath
      const pageNum = page.pageInTarget || (i + 1)
      const url = storedUrl ? `${storedUrl}?t=${timestamp}` : `${pageBasePath}page-${pageNum}.svg?t=${timestamp}`
      try {
        const resp = await fetch(url)
        if (!resp.ok) {
          console.warn(`[Reload] Failed to fetch page ${i + 1}: ${resp.status}`)
          return null
        }
        return { index: i, svgText: await resp.text() }
      } catch (e) {
        console.warn(`[Reload] Error fetching page ${i + 1}:`, e)
        return null
      }
    })
  )

  // Superseded by a newer reload — discard these results
  if (gen !== reloadGeneration) {
    console.log('[Reload] Superseded by newer reload, discarding')
    return { failedPages: [] }
  }

  // Track which pages failed to fetch
  const failedPages: number[] = []
  for (let i = 0; i < results.length; i++) {
    if (!results[i]) failedPages.push(indices[i] + 1)
  }

  // Save old SVG text + text data before overwriting (for change detection)
  const oldSvgTextMap = new Map<number, string | undefined>()
  const oldTextDataMap = new Map<number, PageTextData | null | undefined>()
  for (const result of results) {
    if (!result) continue
    oldSvgTextMap.set(result.index, getSvgText(pages[result.index].shapeId))
    oldTextDataMap.set(result.index, pages[result.index].textData)
  }

  // Capture pre-rebuild text into snapshot store (pages[].textData is still the old text)
  captureSnapshot(pages, Date.now())

  // Process and hot-swap each fetched page
  for (const result of results) {
    if (!result) continue
    const { index, svgText } = result
    const page = pages[index]

    // Identical bytes still prove that this page was fetched for the current
    // sentinel build. Advance its render hash before skipping the text swap.
    const oldSvg = getSvgText(page.shapeId)
    if (oldSvg === svgText) {
      stampRenderHash(page.shapeId, editor)
      continue
    }

    // Rebuild anchor index and viewBox for this page
    const parser = new DOMParser()
    const svgDoc = parser.parseFromString(svgText, 'image/svg+xml')
    const svgEl = svgDoc.querySelector('svg')
    if (svgEl) {
      const vb = svgEl.getAttribute('viewBox')
      if (vb) {
        const parts = vb.split(/\s+/).map(Number)
        if (parts.length === 4) {
          svgViewBoxStore.set(page.shapeId, { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] })
        }
      }
    }
    const views = svgDoc.querySelectorAll('view')
    for (const view of views) {
      const id = view.getAttribute('id')
      if (id) {
        anchorIndex.set(id, {
          pageShapeId: page.shapeId,
          viewBox: view.getAttribute('viewBox') || undefined,
        })
      }
    }

    // For image shapes (PNG format), update the asset directly
    const shape = editor.getShape(page.shapeId)
    if (shape && shape.type === 'image') {
      const dataUrl = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgText)))
      const asset = editor.getAsset(page.assetId)
      if (asset && asset.type === 'image') {
        editor.updateAssets([{
          ...asset,
          props: { ...asset.props, src: dataUrl },
        }])
        console.log(`[Reload] Updated asset for page ${index + 1}`)
      }
    }

    // Re-extract text for selection overlay
    page.textData = await extractTextFromSvgAsync(svgDoc)

    // Detect changed text regions by diffing old vs new.
    // Skip if the raw SVG content is identical (stale reload signal, no actual rebuild).
    const oldSvgText = oldSvgTextMap.get(index)
    const oldTextData = oldTextDataMap.get(index)
    const svgContentChanged = oldSvgText !== undefined && oldSvgText !== svgText
    if (svgContentChanged && oldTextData && page.textData) {
      const regions = diffTextLines(oldTextData, page.textData)
      setChangeHighlights(page.shapeId, regions)
      if (regions.length > 0) {
        console.log(`[Reload] Page ${index + 1}: ${regions.length} changed region(s)`)
        // Auto-dismiss after 3s — don't make the user stare at blue
        setTimeout(() => dismissAllChanges(), 3000)
      }
    }

    // Update reactive SVG text store — triggers component re-render
    setSvgText(page.shapeId, svgText)
    stampRenderHash(page.shapeId, editor)
    console.log(`[Reload] Updated svg-page for page ${index + 1}`)
  }

  // After a full reload, remap annotations and ribbon shapes
  let remapResult: { failed: number; total: number } | undefined
  if (!pageNumbers) {
    remapResult = await remapAnnotations(editor, document)
    // Phase 2: clear stale synctex cache and reposition understanding-line shapes.
    // (diff/png formats already returned early above, so no format check needed)
    clearLineYIndexCache(document.name)
    await remapRibbonSegments(editor, document.name, document.pages)
    await initRibbon(editor, document.name, document.pages)
  }

  console.log(`[Reload] Done — ${indices.length} page(s) updated`)
  return { failedPages, remapResult }
}

/**
 * Parse hyperref anchor ID into a display label.
 * e.g. "equation.2.28" → { type: "equation", displayLabel: "Eq. (2.28)" }
 */
export function anchorIdToLabel(anchorId: string): { type: string; displayLabel: string } {
  const dotIdx = anchorId.indexOf('.')
  if (dotIdx < 0) return { type: anchorId, displayLabel: anchorId }

  const rawType = anchorId.substring(0, dotIdx).toLowerCase()
  const number = anchorId.substring(dotIdx + 1)

  const typeMap: Record<string, string> = {
    equation: 'Eq.',
    theorem: 'Theorem',
    lemma: 'Lemma',
    proposition: 'Proposition',
    corollary: 'Corollary',
    definition: 'Definition',
    remark: 'Remark',
    example: 'Example',
    section: '§',
    subsection: '§',
    subsubsection: '§',
    appendix: 'Appendix',
    figure: 'Figure',
    table: 'Table',
    footnote: 'Footnote',
    hfootnote: 'Footnote',
    item: 'Item',
  }

  const displayType = typeMap[rawType] || (rawType.charAt(0).toUpperCase() + rawType.slice(1))

  if (rawType === 'equation') {
    return { type: 'equation', displayLabel: `${displayType} (${number})` }
  }
  return { type: rawType, displayLabel: `${displayType} ${number}` }
}

/**
 * Create the document's page shapes and sweep shapes the document no longer
 * owns. Every create*Shapes is idempotent -- existing shapes update in place
 * and only non-expected owned shapes are deleted -- so this is safe to run
 * again after sync hydration lands shapes that were not in the store at
 * mount. That second run is not a courtesy: onMount fires before
 * @tldraw/sync delivers the room snapshot, so the mount-time sweep runs
 * against an empty store and every stale shape hydrates afterwards, unswept.
 * Measured on qtm285-book 2026-09-24: 174 per-slide shapes alive with zero
 * tombstones after repeated fresh-tab loads, while the one-doc page beside
 * them carried the new URL -- the sweep ran and saw nothing.
 */
export function syncDocumentShapes(editor: Editor, document: SvgDocument): boolean {
  // Create page shapes if they don't already exist (from Yjs sync)
  if (HTML_PAGE_FORMATS.has(document.format || '')) {
    return createHtmlShapes(editor, document)
  } else if (document.format === 'slides') {
    return createSlidesShapes(editor, document)
  } else if (document.format === 'png') {
    return createImageShapes(editor, document)
  } else {
    return createSvgShapes(editor, document)
  }
}

export function setupSvgEditor(editor: Editor, document: SvgDocument): {
  shapeIdSet: Set<TLShapeId>
  shapeIds: TLShapeId[]
  updateBounds: (bounds: any) => void
  ensurePagesAtBottom: () => void
  refreshPageShapes: () => void
} {
  syncDocumentShapes(editor, document)

  // Correspondences between the paper and its Lean (leanLinks.ts), once per editor.
  if (!leanLinksInstalled.has(editor)) { leanLinksInstalled.add(editor); installLeanLinks(editor, file => readProjectSource(document.name, file)) }

  // Markdown parts (scratch/notes) attached to this project, if any. It
  // decides for itself which formats have parts to read.
  void refreshSvgProjectParts(editor, document)

  const shapeIds = document.pages.map((page) => page.shapeId)
  const shapeIdSet = new Set(shapeIds)

  // Don't let the user unlock the pages
  editor.sideEffects.registerBeforeChangeHandler('shape', (prev, next) => {
    if (!shapeIdSet.has(next.id)) return next
    if (next.isLocked) return next
    return { ...prev, isLocked: true }
  })

  // Clean up global maps when html-page shapes are deleted
  editor.store.listen(({ changes }) => {
    for (const shape of Object.values(changes.removed) as any[]) {
      if (shape?.typeName === 'shape' && shape?.type === 'html-page') {
        cleanupHtmlShapeData(shape.id)
      }
    }
  }, { scope: 'document' })

  // Initialize the single ribbon shape + eraser support
  const ribbonEnabled = document.format !== 'png' && document.format !== 'html' &&
      document.format !== 'slides' && document.format !== 'markdown'
  if (ribbonEnabled) {
    void initRibbon(editor, document.name, document.pages)
    setupRibbonEraser(editor, document.name, document.pages)
  }

  // Make sure the shapes are below any of the other shapes
  function makeSureShapesAreAtBottom() {
    const shapes = [...shapeIdSet]
      .map((id) => editor.getShape(id))
      .filter((s): s is TLShape => s !== undefined)
      .sort(sortByIndex)
    if (shapes.length === 0) return

    const pageId = editor.getCurrentPageId()
    const siblings = editor.getSortedChildIdsForParent(pageId)
    const currentBottomShapes = siblings
      .slice(0, shapes.length)
      .map((id) => editor.getShape(id)!)

    if (currentBottomShapes.every((shape, i) => shape?.id === shapes[i]?.id)) return

    const otherSiblings = siblings.filter((id) => !shapeIdSet.has(id))
    if (otherSiblings.length === 0) return

    const bottomSibling = otherSiblings[0]
    const bottomShape = editor.getShape(bottomSibling)
    if (!bottomShape) return

    const lowestIndex = bottomShape.index
    const indexes = getIndicesBetween(undefined, lowestIndex, shapes.length)

    editor.updateShapes(
      shapes.map((shape, i) => ({
        id: shape.id,
        type: shape.type,
        isLocked: true,
        index: indexes[i],
      }))
    )
  }

  makeSureShapesAreAtBottom()
  placePendingNotes(editor)
  // Only re-sort when a NEW shape is created (and only if it's not one of our page shapes).
  // Skip the change handler entirely — page shapes are locked and can't move, so z-order
  // only needs fixing when new user shapes (notes, drawings) appear.
  editor.sideEffects.registerAfterCreateHandler('shape', (shape, source) => {
    if (!shapeIdSet.has(shape.id)) {
      makeSureShapesAreAtBottom()
      // An agent's note on a rendered page arrives beside it carrying its line;
      // only this browser knows where the line is drawn.
      if ((shape.type as string) === 'math-note' && (shape.meta as any)?.placeOnAnchor) {
        void placeNoteOnAnchor(editor, shape.id)
      }
      // Stamp creation time + authorId (if not already set by server/MCP).
      // In viewer mode, also stamp draft:true — shapes sync normally but are
      // hidden from presenter until published. (The old remove+mergeRemoteChanges
      // approach fought @tldraw/sync's rebase protocol and shapes disappeared.)
      if (source === 'user' && !shape.meta?.createdAt) {
        const isViewerDraft = isDraftMode()
        editor.store.update(shape.id, (s: any) => ({
          ...s,
          meta: {
            ...s.meta,
            createdAt: Date.now(),
            authorId: getViewerId(),
            ...(isViewerDraft ? { draft: true } : {}),
          },
        }))
        if (isViewerDraft) addDraft(shape.id as any)
      }
      // Anchor user-created shapes to source lines (fire-and-forget)
      anchorShape(editor, shape)
      // Magic highlighter: snap highlight strokes to text
      // Shape is created on pointer-down with no segments. Wait for the stroke
      // to complete (user lifts pen), then snap. We detect completion by watching
      // for the editing shape to clear (user finishes the stroke).
      if (shape.type === 'highlight' && source === 'user') {
        // Wait for pen lift by polling editor.inputs.isPointing.
        // editor.on('event', pointer_up) doesn't fire during highlight.drawing state
        // because TLDraw's state machine consumes the event first.
        // isPointing is TLDraw's own reactive state — no event interception needed.
        let done = false

        const processShape = () => {
          if (done) return
          done = true
          const s = editor.getShape(shape.id as any)
          if (!s) { log.warn('outline-hl', 'processShape: shape gone'); return }
          const bounds = editor.getShapePageBounds(shape.id as any)
          log.info('outline-hl', 'processShape', { color: (s.props as any)?.color, w: bounds?.width, h: bounds?.height })
          if (!bounds || (bounds.width < 5 && bounds.height < 10)) { log.warn('outline-hl', 'processShape: too small', { w: bounds?.width, h: bounds?.height }); return }
          // Ribbon zone: highlight drawn in left margin → update understanding lines
          if (isInRibbonZone(editor, shape.id as any)) {
            processRibbonHighlight(editor, shape.id as any, document.name, document.pages)
            return
          }
          snapHighlighterToText(editor, shape.id, document.name, document.targets)
          // HTML/markdown pages have no SyncTeX data; snap to rendered text
          // instead. Each snap is a no-op on the other's page kind.
          snapHtmlHighlightToText(editor, shape.id)
          // Black is cut: the source behind the stroke goes into the editor's
          // yank register (highlightYank.ts). Other colors are untouched.
          void yankHighlightSource(editor, shape.id)
          processHighlightFeedback(editor, shape.id, document.name)
        }

        const tryProcess = () => {
          if (done) return
          const toolPath = editor.root.getPath()
          if (toolPath.includes('.drawing')) {
            setTimeout(tryProcess, 100)
            return
          }
          processShape()
        }

        // Wait 300ms (shape geometry settles), then poll until stroke completes
        setTimeout(tryProcess, 300)
        // Safety fallback: process after 5s regardless
        setTimeout(() => { if (!done) processShape() }, 5000)
      }
    }
  })

  // Re-saturate addressed highlights on tap/click.
  // When a highlight has meta.addressed = true, clicking it re-activates it
  // (sets addressed = false, restores opacity) so the agent retries.
  editor.on('event', (event) => {
    if (event.name !== 'pointer_up' || event.type !== 'pointer') return
    const selectedIds = editor.getSelectedShapeIds()
    if (selectedIds.length !== 1) return
    const shape = editor.getShape(selectedIds[0])
    if (!shape || shape.type !== 'highlight') return
    if (!shape.meta?.addressed) return
    // Re-saturate: clear addressed flag and restore opacity
    editor.store.update(shape.id, (s: any) => ({
      ...s,
      opacity: 1,
      meta: { ...s.meta, addressed: false },
    }))
  })

  // Drag-to-merge is handled by onTranslateEnd in MathNoteShapeUtil
  // (fires only on drop, not mid-drag)

  // Constrain the camera to the bounds of the pages. A 0-page document
  // (wiped/unbuilt output) has no first page: fall back to a default
  // page-sized box so mount completes instead of throwing on pages[0].
  let targetBounds = initialCameraBounds(document.pages)

  const isSlides = document.format === 'slides'

  function applyCameraBounds() {
    if (isSlides) {
      // Spatial slides: free camera within canvas bounds, initial zoom fits first slide
      editor.setCameraOptions({
        constraints: {
          bounds: targetBounds,
          padding: { x: 16, y: 16 },
          origin: { x: 0, y: 0 },
          initialZoom: 'default',
          baseZoom: 'default',
          behavior: 'free',
        },
      })
      // Center camera on the first slide, framed exactly as the navigator
      // frames every slide: the whole slide plus its parent-drawn frame,
      // fitted and centered, so first paint and post-mount agree.
      //
      // "First slide" is no longer the first PAGE. A deck is one page shape
      // carrying the whole strip -- one document, one webR session -- so its
      // width is every column, and using it here fits the strip instead of a
      // slide. Measured: z came out 0.027 against SPATIAL_MAP_ZOOM 0.28, so
      // every slide rendered as a map placeholder and the deck looked empty.
      // deckLayout carries the slide's own box, which is what this always meant.
      const first = document.pages[0]
      const firstSlide = document.deckLayout?.rects?.[0]
      const slideWidth = firstSlide?.width ?? first?.width
      const slideHeight = firstSlide?.height ?? first?.height
      if (first && slideWidth) {
        const vp = editor.getViewportScreenBounds()
        if (!firstSlide || !slideHeight) {
          // No slide boxes, no frame: the previous behavior exactly —
          // width-only fit, top-aligned.
          const z = Math.min(1, vp.width / slideWidth)
          editor.setCamera({
            x: -(first.bounds.x) + (vp.width / z - slideWidth) / 2,
            y: -(first.bounds.y),
            z,
          })
        } else {
          // The same framed fit the navigator uses (SlidesNavigator
          // navigateToSlide): width AND height, centered, with room for the
          // parent-drawn frame. Width-only fitting clips the slide
          // vertically on first paint — 1290x1000 in 1200x838 loses its
          // bottom until the navigator re-frames.
          const z = Math.min(
            1,
            vp.width / (slideWidth + DECK_FRAME_OUTSET * 2),
            vp.height / (slideHeight + DECK_FRAME_OUTSET * 2),
          )
          editor.setCamera({
            x: -(first.bounds.x + firstSlide.x) + (vp.width / z - slideWidth) / 2,
            y: -(first.bounds.y + firstSlide.y) + (vp.height / z - slideHeight) / 2,
            z,
          })
        }
      }
    } else {
      const constraintsFor = (bounds: Box) => ({
        constraints: {
          bounds,
          padding: { x: 100, y: 50 },
          origin: { x: 0.5, y: 0 },
          initialZoom: 'fit-x-100' as const,
          baseZoom: 'default' as const,
          behavior: 'free' as const,
        },
      })
      // A document whose chapters sit on separate TLDraw pages spreads them side
      // by side, so fitting the width of all of them frames the first chapter at
      // a hundredth of its size. On a copy whose pages are files, nothing else
      // positions the first view (no book collection, no saved camera), so it
      // fits the first page's own width; the constraints then widen to the whole
      // document without moving the camera. Other modes are unchanged.
      const firstPage = document.pages[0]
      const spreadAcrossPages = PAGES_FROM === 'files'
        && new Set(document.pages.map(page => page.tldrawPageId)).size > 1
      editor.setCameraOptions(constraintsFor(spreadAcrossPages && firstPage ? firstPage.bounds : targetBounds))
      editor.setCamera(editor.getCamera(), { reset: true })
      if (spreadAcrossPages) {
        const camera = editor.getCamera()
        editor.setCameraOptions(constraintsFor(targetBounds))
        editor.setCamera({ x: camera.x, y: camera.y, z: camera.z })
      }
    }
  }

  // Constraints only — never move the camera. Used by the viewport-size signal
  // and by the post-merge page refresh, both of which must not jump the reader.
  function applyPageConstraints() {
    editor.setCameraOptions({
      constraints: {
        bounds: targetBounds,
        padding: isSlides ? { x: 16, y: 16 } : { x: 100, y: 50 },
        origin: { x: isSlides ? 0 : 0.5, y: 0 },
        initialZoom: isSlides ? 'default' : 'fit-x-100',
        baseZoom: 'default',
        behavior: 'free',
      },
    })
  }

  let isMobile = editor.getViewportScreenBounds().width < 840

  react('update camera', () => {
    const isMobileNow = editor.getViewportScreenBounds().width < 840
    if (isMobileNow === isMobile) return
    isMobile = isMobileNow
    // Update constraints only — don't reset camera position (that would jump the user)
    applyPageConstraints()
  })

  // The zoom-out floor belongs to the spatial world, not to reading: the Map has
  // to frame a world whose documents sit WORLD_GAP apart. Extending the ladder
  // downward leaves every original adjacent pair intact, so zoomIn and zoomOut
  // select the same steps as before at any zoom above the extension. Every later
  // setCameraOptions call here merges over this one, so the constraints updates
  // below preserve it.
  const { zoomSteps } = editor.getCameraOptions()
  const spatialFloorTop = SPATIAL_MAP_ZOOM_STEPS[SPATIAL_MAP_ZOOM_STEPS.length - 1]
  editor.setCameraOptions({
    zoomSteps: [...SPATIAL_MAP_ZOOM_STEPS, ...zoomSteps.filter(z => z > spatialFloorTop)],
  })

  applyCameraBounds()

  const result = {
    shapeIdSet,
    shapeIds,
    updateBounds: (newBounds: any) => {
      const prevW = targetBounds.w
      const cam = editor.getCamera()
      targetBounds = newBounds
      editor.setCameraOptions({
        constraints: {
          bounds: targetBounds,
          padding: isSlides ? { x: 16, y: 16 } : { x: 100, y: 50 },
          origin: { x: isSlides ? 0 : 0.5, y: 0 },
          initialZoom: isSlides ? 'default' : 'fit-x-100',
          baseZoom: 'default',
          behavior: 'free',
        },
      })
      if (newBounds.w > prevW * 1.2 && !isSlides) {
        editor.setCamera(editor.getCamera(), { reset: true })
      } else {
        editor.setCamera({ x: cam.x, y: cam.y, z: cam.z })
      }
    },
    ensurePagesAtBottom: makeSureShapesAreAtBottom,
    refreshPageShapes: () => {
      // After a manifest rebuild changes the page set, the id set captured here
      // and the camera bounds computed from the old pages describe the old set.
      // The Set and the array are refilled in place because the handlers that
      // close over them (lock enforcement, bottom-sort, after-create) must see
      // the new pages; the constraints are then recomputed without moving the
      // camera, and the z-order is re-asserted.
      shapeIdSet.clear()
      shapeIds.length = 0
      for (const page of document.pages) {
        shapeIdSet.add(page.shapeId)
        shapeIds.push(page.shapeId)
      }
      targetBounds = liveCameraBounds(document.pages, id => editor.getShape(id))
      applyPageConstraints()
      makeSureShapesAreAtBottom()
    },
  }

  // --- Dynamic visibility CSS engine ---
  // Targets foreign annotation shapes by [data-shape-id] — no store mutations, purely local.
  {
    const styleEl = window.document.createElement('style')
    window.document.head.appendChild(styleEl)

    function rebuildVisibilityCSS() {
      const visMode = getVisibilityMode()
      const allShapes = editor.getCurrentPageShapes()
      const localViewerId = getViewerId()

      // Own draft shapes: visible but dimmed so viewer knows they're unpublished
      const ownDraftSelectors = allShapes
        .filter(s => isDraft(s.id))
        .map(s => `[data-shape-id="${s.id}"]`)

      // Foreign draft shapes: always hidden regardless of visibility mode.
      // Shapes synced from server with meta.draft:true that belong to another viewer.
      const foreignDraftSelectors = allShapes
        .filter(s => !shapeIdSet.has(s.id))
        .filter(s => (s.meta as any)?.draft === true)
        .filter(s => (s.meta as any)?.authorId !== localViewerId)
        .filter(s => !isDraft(s.id))
        .map(s => `[data-shape-id="${s.id}"]`)

      let css = ''

      if (ownDraftSelectors.length > 0) {
        const hovering = getDraftHovering()
        css += `${ownDraftSelectors.join(',\n')} {
          opacity: ${hovering ? '1' : '0.6'} !important;
          filter: ${hovering ? 'none' : 'saturate(0.35)'} !important;
          transition: opacity 0.15s, filter 0.15s;
        }\n`
      }

      if (foreignDraftSelectors.length > 0) {
        css += `${foreignDraftSelectors.join(',\n')} {
          opacity: 0 !important;
          pointer-events: none !important;
        }\n`
      }

      if (visMode !== 'visible') {
        const opacity = visMode === 'faint' ? '0.07' : '0'
        const foreignSelectors = allShapes
          .filter(s => !shapeIdSet.has(s.id))
          .filter(s => (s.meta as any)?.authorId !== localViewerId)
          .filter(s => !isDraft(s.id))
          .filter(s => (s.meta as any)?.draft !== true)
          .map(s => `[data-shape-id="${s.id}"]`)

        if (foreignSelectors.length > 0) {
          css += `${foreignSelectors.join(',\n')} {
            opacity: ${opacity} !important;
            pointer-events: none !important;
            transition: opacity 0.3s;
          }\n`
        }
      }

      styleEl.textContent = css
    }

    void subscribeVisibility(rebuildVisibilityCSS)
    void subscribeDrafts(rebuildVisibilityCSS)
    void subscribeDraftHovering(rebuildVisibilityCSS)
    let rebuildTimer: ReturnType<typeof setTimeout>
    const debouncedRebuild = () => {
      clearTimeout(rebuildTimer)
      rebuildTimer = setTimeout(rebuildVisibilityCSS, 100)
    }
    void editor.store.listen(debouncedRebuild, { scope: 'document' })
    rebuildVisibilityCSS()
    // Note: cleanup not strictly needed (editor outlives this setup)
  }

  // Restore magic highlights from persisted metadata shapes
  setTimeout(() => restoreHighlightsFromShapes(editor), 1000)

  // Hover glow: tint text when hovering a highlight shape in select mode.
  // Uses store.listen on pointer scope to detect hoveredShapeId changes.
  {
    let glowCleanup: (() => void) | null = null
    let glowShapeId: string | null = null
    let cleanupTimer: ReturnType<typeof setTimeout> | null = null
    editor.store.listen(() => {
      try {
        // If cursor is over the source-context card, ignore hover changes
        // entirely. TLDraw keeps hover-testing for shapes underneath the card
        // (svg-page, other highlights), and any non-null hoveredId would
        // otherwise tear the card down out from under the user's cursor.
        // The card's own mouseleave (attached at card creation below) handles
        // cleanup when the cursor actually leaves it.
        if (globalThis.document.querySelector('.hl-source-card:hover')) return
        const hoveredId = editor.getHoveredShapeId()
        const id = hoveredId ?? null
        if (id === glowShapeId) return
        // Bridge zone: delay cleanup so cursor can move to the card
        if (!id && glowCleanup) {
          glowShapeId = null // prevent subsequent fires from resetting the timer
          if (cleanupTimer) clearTimeout(cleanupTimer)
          cleanupTimer = setTimeout(() => {
            // Check if cursor is over the card (use globalThis.document — `document` is the SvgDocument parameter)
            const card = globalThis.document.querySelector('.hl-source-card:hover')
            if (card) {
              // Card is hovered — keep it alive, listen for card mouseleave
              const onLeave = () => {
                card.removeEventListener('mouseleave', onLeave)
                if (glowCleanup) { glowCleanup(); glowCleanup = null }
                glowShapeId = null
              }
              card.addEventListener('mouseleave', onLeave)
              return
            }
            if (glowCleanup) { glowCleanup(); glowCleanup = null }
            glowShapeId = null
          }, 300)
          return
        }
        if (cleanupTimer) { clearTimeout(cleanupTimer); cleanupTimer = null }
        if (glowCleanup) { glowCleanup(); glowCleanup = null }
        glowShapeId = id
        if (id) {
          const shape = editor.getShape(id)
          if (shape?.type === 'highlight') {
            // Delay showing the source context card to avoid accidental triggers
            const hoverTimer = setTimeout(() => {
              // Re-check that we're still hovering this shape
              if (editor.getHoveredShapeId() !== id) return
              const cardOff = showSourceContextCardForShape(editor, id)
              // Wire the card's own mouseleave to glowCleanup, so the card
              // dies when the cursor actually leaves it — independent of
              // TLDraw hover state. This is the canonical dismissal path
              // once the card is shown; the bridge timer below only matters
              // for the case where the cursor exits the highlight without
              // ever reaching the card.
              const cardEl = globalThis.document.querySelector('.hl-source-card') as HTMLElement | null
              if (cardEl) {
                const onCardLeave = () => {
                  cardEl.removeEventListener('mouseleave', onCardLeave)
                  if (glowCleanup) { glowCleanup(); glowCleanup = null }
                  glowShapeId = null
                }
                cardEl.addEventListener('mouseleave', onCardLeave)
              }
              glowCleanup = () => { cardOff?.() }
            }, 500)
            glowCleanup = () => { clearTimeout(hoverTimer) }
          }
          // Show transcription toast on hover for recognized draw shapes
          if (shape?.type === 'draw' && (shape.meta as any)?.transcription) {
            glowCleanup = showTranscriptionToast(editor, shape)
          }
        }
      } catch { /* editor not ready */ }
    }, { source: 'all', scope: 'session' })
  }

  return result
}
