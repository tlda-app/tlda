import { attachBrowsePencilGestures } from '../tools/browsePencilGestures'
import { attachHtmlSourceClick } from '../htmlSourceClick'
import { attachPaperLeanSourceClick, jumpToPaperLeanEntry, PAPER_LEAN_URL_RE } from '../paperLeanJump'
import { setPaperLeanReturn } from '../paperLeanVisibility'
import { openSource } from '../sourceEditorJump'
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  T,
  Vec,
  createShapeId,
  useEditor,
  useValue,
  stopEventPropagation,
  Box,
} from 'tldraw'
import type { Editor, TLPageId, TLShape, TLShapeId } from 'tldraw'
import { useContext, useEffect, useRef, useState, useCallback } from 'react'
import { appendToken, canPresent, isPresentPermissionKnown, subscribeCanPresent } from '../authToken'
import { isClassroomDocumentWorkspace } from '../classroom/classroomDocumentWorkspace'
import { isClassroomSurface } from '../classroom/classroomSurface'
import { DeckLintFlagPills } from '../DeckLintFlags'
import { lintFlagsSurfaceAllowed } from '../deck-lint-flags.mjs'
import { presentationLocationMatchesPage, presentationRoute } from '../presentationRoute'
import { createMeasuredGeometryWriter } from '../measuredGeometryWrite'
import { ANCHOR_RESOLVE_TIMEOUT_MS, bookMemberLinkPath, createLinkPeekTracker, linkPlaceMissing, linkTargetNotFoundMessage, createNavigateDedupe, docviewInLayoutExtent, findNavigateTargetShape, iframeServesShapeId, isFailedDocumentLoad, htmlPageReloadUrl, resolvePageLinkPreviewHref, workspaceLinkHref } from '../html-page-navigation-helpers'
import { goToDeckPlace, hideSlide, showAnySlidePreview } from '../sourceSlideHover'
import { eyeOpenDelayMs, eyeTriggerOpens, linkPreviewMode } from '../previewEye'
import { getDeviceId, getHumanId, isDeviceReady } from '../fleet/fleet-data.mjs'
import { dispatchManagedAnnotationViewerRequest } from '../wm/annotation-viewer-surface'
import { htmlMarkedElementNear, htmlSlideCanvasBox } from '../htmlSourceAnchors'
import { placeElement, placeStep, resolveSlideFrame } from '../slideFramePlace'
import { parseDocPlaceFragment } from '../../shared/doc-place.mjs'
import { isMyFleetShape } from './fleet-ownership'
import { isDocumentPageShape } from './document-pages'
import { staleFigureShapeIds } from './figureReportInvalidation'
import { htmlIframeElements, noteHtmlIframeLoaded, noteHtmlIframeUpdateFailed, disposeHtmlIframeLoadWaiters } from '../htmlIframeRegistry'
import { HtmlPageFrame } from './HtmlPageFrame'
import { recordPlaceDeparture } from '../placeStack'
import {
  installHtmlNavigationHistory,
  recordHtmlNavigationEnd,
  recordHtmlNavigationStart,
} from '../html-page-navigation-history'
import { spatialLodLevelForZoom } from '../spatialDocumentWorld'
import { getOptionalVisibilityViewport, useIsInViewport, useVisibilityViewportId, useViewportFullDetail, visibilityViewportPageBounds } from './useIsInViewport'
import { PDF_HEIGHT } from '../layoutConstants'
import { deckLayout, deckArrangementOptions, DECK_FRAME_OUTSET, withMeasuredHeights, type DeckSlideRect } from '../loaders/deckLayout'
import { deckArrangementLevel, deckArrangementPresented, pageNearItsViewport, pageOrArrangementNearViewport } from '../loaders/deckWriting'
import { clearLiveDeckLayout, recordLiveDeckLayout } from '../loaders/bookDeckInView'
import { holdDeckStill } from '../deckCameraHold'
import { deckReloadAddress, noteDeckFragmentReport, noteDeckFrameLoaded } from '../deckFramePlace'
import { isDeckNavActive, postDeckNavActive, slideIframe } from '../deckNavHandshake'
import { clearHtmlTextSelection, recordHtmlTextSelection } from '../htmlSelection'
import { attachRglFigureSync } from '../rglFigureSync'
import { attachCanvasMarksInput } from '../canvasMarksInput'
import { GestureInterpreter } from '@tldraw/editor'
import { PAGES_FROM } from '../activeConfig'
import { documentBase, fetchBookCollections, FILES_BASE, type BookCollection } from '../pageSource'
import { resolveShapeUrlForCurrentPage, resolveShapeUrlForServeBase } from '../shapeUrlBase'
import { ProjectContext, PanelContext } from '../PanelContext'
import { DocumentDownloadButton } from './DocumentDownloadButton'
import { previewShapeUrl, retriedPreviewUrl } from '../hooks/docVersionReload'
import type { PreviewUrl } from '../hooks/docVersionReload'
import { isLinearizeCaptureRequested } from '../linearizeDeckExport'
import { ExportPlayback } from '../recording/exportPlayback'
import { presentationPath } from '../presentationRoute'
import { clearHtmlHeadingOutline, setHtmlHeadingOutline } from '../htmlHeadingOutline'
import { DeckMidLevel } from './DeckMidLevel'
import { DeckWalkthrough } from '../DeckWorkflow'

/** The app route this window opened, when it names one page of a document. */
const APP_ROUTE = (() => { const route = presentationRoute(window.location.pathname, window.location.search); return route?.mode === 'app' && route.location ? route : null })()

/** How many pages either side of the viewport keep their iframe mounted, on
 *  each axis. Measured in pages rather than viewports so it means the same
 *  thing however far apart a document sets them. */
const PREFETCH_PAGES = 3

// Heading Y positions reported by bridge scripts, keyed by shape ID
export const htmlHeadingPositions = new Map<string, Record<string, number>>()

// Last link peek, for the second-click-commits rule: a repeated click on the
// same link, with no docview interaction in between, navigates the main view.
const linkPeekTracker = createLinkPeekTracker()

// One post, one handling: every mount of the target shape hears the same
// postMessage, and the second mount would read the first mount's fresh peek
// as a repeat click and commit it.
const navigateDedupe = createNavigateDedupe()

// Book membership for routing links between members. One read serves the
// clicks of the next minute: it took 3.9s on testing (2026-11-06), and a
// member joining a book does not need to be seen faster than that. A failed
// read answers no membership, which leaves the link's own failure report.
const BOOK_MEMBERSHIP_TTL_MS = 60_000
let bookMembershipRead: { at: number; collections: Promise<BookCollection[]> } | null = null
function bookMembershipForLinks(): Promise<BookCollection[]> {
  if (!bookMembershipRead || Date.now() - bookMembershipRead.at > BOOK_MEMBERSHIP_TTL_MS) {
    bookMembershipRead = {
      at: Date.now(),
      collections: fetchBookCollections().then(r => r.collections).catch(error => {
        console.warn('[tlda-navigate] book membership unavailable for link routing', error)
        bookMembershipRead = null
        return []
      }),
    }
  }
  return bookMembershipRead.collections
}

// Anchors awaiting tab-pane activation in late-mounting iframes, keyed by
// shape ID. A peek's click-path broadcast only reaches live instances; a
// docview iframe mounting after the click converges when its own load
// signals (headings, resize) arrive and re-fire the activation post.
const pendingPaneActivations = new Map<string, { anchor: string; until: number }>()

/** How long after a peek a load signal still re-fires pane activation. */
const PANE_ACTIVATION_RETRY_MS = 10000

function postPaneActivationToShapeIframes(shapeId: string, anchor: string) {
  if (typeof document === 'undefined' || !anchor) return
  document.querySelectorAll('iframe').forEach((iframe) => {
    if (!iframeServesShapeId(iframe.getAttribute('src'), shapeId)) return
    try {
      iframe.contentWindow?.postMessage({ type: 'tlda-activate-pane', anchor }, '*')
    } catch {
      // A detached or cross-origin frame: the live instances still converge.
    }
  })
}

function retryPendingPaneActivation(shapeId: string) {
  const pending = pendingPaneActivations.get(shapeId)
  if (!pending) return
  if (Date.now() > pending.until) {
    pendingPaneActivations.delete(shapeId)
    return
  }
  postPaneActivationToShapeIframes(shapeId, pending.anchor)
}

/** Get the Y offset of a heading anchor within an HTML page shape, or undefined if not found. */
export function getHtmlHeadingY(shapeId: string, anchor: string): number | undefined {
  return htmlHeadingPositions.get(shapeId)?.[anchor]
}

/** Resolve link places from the target's own live document, including deck beats. */
function htmlLinkPosition(editor: Editor, target: HtmlPageShapeRecord, anchor: string) {
  const place = parseDocPlaceFragment(anchor)
  const heading = place?.kind === 'slide' ? place.slideId : anchor
  const iframe = htmlIframeElements.get(target.id)
  const doc = iframe?.contentDocument
  const element = doc && (place?.kind === 'line'
    ? htmlMarkedElementNear(doc, target.props.source || '', place.file || target.props.source || '', place.line)
    : place ? placeElement(doc, place) : doc.getElementById(heading))
  if (element && doc && iframe) {
    const box = htmlSlideCanvasBox(target, editor.getShapePageBounds(target.id), () => element)
    if (!box && target.props.url?.includes('_tldaDeck=1')) return null
    const section = element.closest('section')
    const reveal = (iframe.contentWindow as (Window & {
      Reveal?: { isReady?: () => boolean; getIndices?: (slide: Element) => { h: number; v?: number } }
    }) | null)?.Reveal
    const at = section && reveal?.isReady?.() ? reveal.getIndices?.(section) : null
    if (place && (box || at)) return {
      y: box ? box.y - target.y : 0,
      centerX: box ? box.x + box.w / 2 : target.x + target.props.w / 2,
      deckPlace: {
        shapeId: target.id,
        indexh: box?.indexh ?? at!.h,
        indexv: box?.indexv ?? at!.v ?? 0,
        step: placeStep(place, element),
      },
    }
    if (place?.kind === 'line' && element.getClientRects().length) {
      const frameRect = iframe.getBoundingClientRect()
      const scale = iframe.clientHeight ? frameRect.height / iframe.clientHeight : 1
      const point = editor.screenToPage({ x: frameRect.left, y: frameRect.top + element.getBoundingClientRect().top * scale })
      return { y: point.y - target.y }
    }
  }
  const y = htmlHeadingPositions.get(target.id)?.[heading]
  return y == null ? null : { y }
}

/** Clean up global maps for a deleted shape. Call from store listener on shape removal. */
export function cleanupHtmlShapeData(shapeId: string) {
  htmlHeadingPositions.delete(shapeId)
  clearHtmlHeadingOutline(shapeId)
  htmlFigureKeys.delete(shapeId)
  htmlIframeElements.delete(shapeId)
  // The shape is gone, so no reload of it can ever complete. Release the
  // waiters rather than leave them pending on a document that will not arrive.
  disposeHtmlIframeLoadWaiters(shapeId)
  htmlScrollyRegions.delete(shapeId)
  clearHtmlTextSelection(shapeId)
}

let navigateToast: HTMLDivElement | null = null
let navigateToastTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Say a dead navigation on the surface, next to the shape it started from.
 * A `tlda-navigate` that matches nothing used to end in a console warning,
 * which is a log-only error: the click visibly does nothing and the reader
 * cannot tell a broken app from a link with nowhere to go.
 */
export function showNavigateToast(editor: Editor, shapeId: TLShapeId, message: string) {
  try {
    if (navigateToastTimer) clearTimeout(navigateToastTimer)
    navigateToastTimer = null
    if (navigateToast) { navigateToast.remove(); navigateToast = null }
    const bounds = editor.getShapePageBounds(shapeId)
    const screen = bounds
      ? editor.pageToScreen({ x: bounds.maxX, y: bounds.minY })
      : { x: window.innerWidth / 2, y: 80 }
    const toast = document.createElement('div')
    toast.setAttribute('role', 'status')
    toast.textContent = message
    Object.assign(toast.style, {
      position: 'fixed',
      left: `${Math.max(8, Math.min(screen.x - 320, window.innerWidth - 340))}px`,
      top: `${Math.max(screen.y + 8, 8)}px`,
      maxWidth: '320px',
      padding: '8px 12px',
      background: 'rgba(20, 20, 24, 0.92)',
      color: '#fff',
      fontSize: '12px',
      lineHeight: '1.4',
      borderRadius: '6px',
      zIndex: '99999',
      pointerEvents: 'none',
      fontFamily: 'system-ui, sans-serif',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
    })
    document.body.appendChild(toast)
    navigateToast = toast
    navigateToastTimer = setTimeout(() => {
      toast.remove()
      if (navigateToast === toast) navigateToast = null
      navigateToastTimer = null
    }, 4500)
  } catch {
    // A toast that cannot mount must never break the navigation it reports on.
  }
}

// Scrollytelling region metadata reported by bridge scripts, keyed by shape ID
export interface ScrollyStep {
  y: number           // document offset (px from top of iframe content)
  label: string       // step label from data-labels
  imageUrl: string    // absolute URL to the step's SVG image
  text: string        // step narrative text content
}

export interface ScrollyRegion {
  id: string          // container ID or generated
  startY: number      // top of the image-toggle container
  endY: number        // bottom of the last step element
  steps: ScrollyStep[]
}

export const htmlScrollyRegions = new Map<string, ScrollyRegion[]>()

// Last figure-membership key reported per page, keyed by shape ID. Figure
// records are addressed by doc-order index, which a rebuild can reassign,
// so a new or changed key retires every record from the old document (see the
// tlda-figures handler). Skipped inactive-pane indices are never
// re-reported, which is what used to leave them painting stale figures.
const htmlFigureKeys = new Map<string, string>()


// Post-hydration figure reconcile, called once per document from the
// synced-remote effect in SvgDocument. Any baseline present now was set by a
// keyed report that arrived before the room snapshot hydrated, so its retire
// saw a partial store; drop those baselines and ask the live iframes for
// fresh authoritative keyed reports, each of which retires as a first report
// in the tlda-figures handler. Pages that never reported need nothing: their
// eventual first report is necessarily post-hydration. This touches only the
// key map and live iframe windows — no store records here; the handler's
// retire stays the single deletion path (svg-figure records parented to the
// reporting page, nothing else).
export function reconcileFigureReportsAfterHydration(shapeIds: TLShapeId[]) {
  for (const id of shapeIds) {
    if (!htmlFigureKeys.delete(id)) continue
    // No entry: the frame is not live (never loaded, torn down, or gone).
    // Skip the request — the frame's own load sequence always schedules
    // fresh keyed reports, which now arrive as first reports and retire;
    // a deleted page already cleared its baseline via cleanupHtmlShapeData.
    const frame = htmlIframeElements.get(id)
    if (!frame) continue
    // Null window: detached since registration. Skip — remount re-registers
    // and re-reports through the same first-report path.
    const win = frame.contentWindow
    if (!win) continue
    win.postMessage({ type: 'tlda-request-figures' }, '*')
  }
}

// What the served page said about its own health, keyed by shape. Reported even
// when healthy, so "checked and fine" is distinguishable from "never checked".
export type DocHealthProbe = {
  state: 'ok' | 'broken' | 'absent' | 'pending' | 'unknown'
  why?: string
  [key: string]: unknown
}
export type DocHealthReport = {
  math: DocHealthProbe
  webr: DocHealthProbe
  reveal: DocHealthProbe
  images?: DocHealthProbe
  broken: string[]
  // A probe that threw. Kept apart from `broken`: "it is wrong" and "I could
  // not tell" are different answers, and neither one is healthy.
  unknown?: string[]
}
export const htmlDocHealth = new Map<string, DocHealthReport>()

type HtmlPageShapeRecord = {
  id: TLShapeId
  x: number
  y: number
  parentId?: TLPageId
  props: { w: number; h: number; url?: string; source?: string }
  meta?: Record<string, unknown>
}

function isHtmlPageShapeRecord(value: unknown): value is HtmlPageShapeRecord {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { type?: unknown; x?: unknown; y?: unknown; props?: { w?: unknown; h?: unknown } }
  return (
    candidate.type === 'html-page' &&
    typeof candidate.x === 'number' &&
    typeof candidate.y === 'number' &&
    typeof candidate.props?.w === 'number' &&
    typeof candidate.props?.h === 'number'
  )
}

function htmlPageIframeTitle(shape: HtmlPageShapeRecord) {
  const source = shape.props.source?.trim()
  if (source) return `HTML document page: ${source}`
  const path = (shape.props.url || '').split(/[?#]/)[0]
  const filename = path.split('/').filter(Boolean).pop()
  return filename ? `HTML document page: ${filename}` : 'HTML document page'
}

type FleetDocviewShapeRecord = {
  id: TLShapeId
  type: 'fleet-docview'
  isLocked?: boolean
  meta?: { fleetLayoutOffset?: { x: number; y: number } }
  props: Record<string, unknown>
}

function setCameraKeepingDocumentMargin(
  editor: Editor,
  targetShape: HtmlPageShapeRecord,
  targetY: number,
  targetScreenYFraction: number,
  sourceLeftScreen: number | null,
  animation = true,
) {
  const camera = editor.getCamera()
  const viewport = editor.getViewportScreenBounds()
  const z = camera.z || 1
  const targetScreenY = viewport.y + viewport.h * targetScreenYFraction
  // Subtract the canvas origin before dividing by zoom. tldraw's projection is
  // `(x + camera.x) * camera.z + screenBounds.x`, so its inverse has to remove
  // screenBounds first; dividing a raw client coordinate by z treats the canvas
  // as if it started at the window origin. That is true today, which is why this
  // has never misbehaved — and it stops being true the moment the canvas is
  // inset, at which point the camera lands somewhere plausible and wrong. The Y
  // term already carried `viewport.y` into the numerator without ever taking it
  // out again, so the two axes disagreed about their own convention.
  const nextCamera = {
    x: sourceLeftScreen == null ? camera.x : (sourceLeftScreen - viewport.x) / z - targetShape.x,
    y: (targetScreenY - viewport.y) / z - targetY,
    z,
  }
  editor.setCamera(nextCamera, animation ? { animation: { duration: 300 } } : undefined)
}

function isFleetDocviewShapeRecord(value: unknown): value is FleetDocviewShapeRecord {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { id?: unknown; type?: unknown; isLocked?: unknown; props?: unknown }
  return (
    typeof candidate.id === 'string' &&
    candidate.type === 'fleet-docview' &&
    (candidate.isLocked === undefined || typeof candidate.isLocked === 'boolean') &&
    !!candidate.props &&
    typeof candidate.props === 'object'
  )
}

function updateFleetDocview(
  editor: Editor,
  shape: FleetDocviewShapeRecord,
  props: Record<string, unknown>,
) {
  const write = () => {
    if (shape.isLocked) {
      editor.updateShape({ id: shape.id, type: shape.type, isLocked: false } as unknown as Parameters<typeof editor.updateShape>[0])
    }
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      props: { ...shape.props, ...props },
    } as unknown as Parameters<typeof editor.updateShape>[0])
  }
  editor.run(write, { history: 'ignore' })
}

function activeFleetDocview(editor: Editor) {
  const shapes = editor.getCurrentPageShapes() as unknown[]
  return shapes.find(value => (
    isFleetDocviewShapeRecord(value) && String(value.id).endsWith('-app-local')
  )) as FleetDocviewShapeRecord | undefined
    ?? shapes.find(isFleetDocviewShapeRecord)
}

/**
 * The reader's layout docview on this page, if they have one: owned by this
 * reader and placed within the visible layout around the document. Another
 * reader's panel is never a target, and neither is a shape marooned thousands
 * of units from the document. Without one, link clicks navigate the main view.
 */
function memberLayoutDocview(editor: Editor): FleetDocviewShapeRecord | undefined {
  let mine: FleetDocviewShapeRecord[] = []
  try {
    mine = (editor.getCurrentPageShapes() as unknown[]).filter(
      (s): s is FleetDocviewShapeRecord => isFleetDocviewShapeRecord(s) && isMyFleetShape(s),
    )
  } catch {
    return undefined
  }
  if (mine.length === 0) return undefined
  let doc: { x: number; y: number; w: number; h: number } | null = null
  try {
    let minLeft = Infinity, minTop = Infinity, maxRight = -Infinity, maxBottom = -Infinity
    for (const s of editor.getCurrentPageShapes()) {
      if (!isDocumentPageShape(s)) continue
      const b = editor.getShapePageBounds(s.id)
      if (!b) continue
      if (b.x < minLeft) minLeft = b.x
      if (b.y < minTop) minTop = b.y
      if (b.x + b.w > maxRight) maxRight = b.x + b.w
      if (b.y + b.h > maxBottom) maxBottom = b.y + b.h
    }
    if (isFinite(minLeft) && isFinite(minTop) && isFinite(maxRight) && isFinite(maxBottom)) {
      doc = { x: minLeft, y: minTop, w: maxRight - minLeft, h: maxBottom - minTop }
    }
  } catch {
    doc = null
  }
  if (!doc) return undefined
  const placed = mine.filter(s => {
    try {
      const b = editor.getShapePageBounds(s.id)
      // Layout panels live in their owner's lane; compare in document coordinates.
      const offset = s.meta?.fleetLayoutOffset
      return !!b && docviewInLayoutExtent(doc!, {
        x: b.x - (offset?.x ?? 0),
        y: b.y - (offset?.y ?? 0),
        w: b.w,
        h: b.h,
      })
    } catch {
      return false
    }
  })
  return placed.find(s => String(s.id).endsWith('-app-local')) ?? placed[0]
}

type MermaidDiagramPayload = {
  id: string
  source: string
  offsetX: number
  offsetY: number
  w?: number
  h?: number
  docWidth?: number
}

const MERMAID_RENDER_VERSION = 3
const mermaidRenderInFlight = new Set<string>()

type MermaidShapeMeta = {
  tldaMermaid?: {
    htmlShapeId?: TLShapeId
    diagramId?: string
    fingerprint?: string
    renderVersion?: number
  }
}

function hashMermaidSource(source: string) {
  let hash = 5381
  for (let i = 0; i < source.length; i++) hash = ((hash << 5) + hash) ^ source.charCodeAt(i)
  return (hash >>> 0).toString(36)
}

function isShapeRecord(record: unknown): record is TLShape {
  return (
    !!record &&
    typeof record === 'object' &&
    (record as { typeName?: unknown }).typeName === 'shape' &&
    typeof (record as { id?: unknown }).id === 'string'
  )
}

function quartoColumnLayoutWidth(doc: Document): number | null {
  const grid = doc.querySelector<HTMLElement>('#quarto-content.page-columns')
  const view = doc.defaultView
  if (!grid || !view) return null

  // Quarto contracts its body column to fit the iframe. Recover the page's
  // native column and gutters from its loaded stylesheet, rather than use a
  // fixed iframe width that can select a narrower responsive layout.
  let columns = ''
  const readRules = (rules: CSSRuleList) => {
    for (const rule of Array.from(rules)) {
      if (rule.type === CSSRule.MEDIA_RULE && !view.matchMedia((rule as CSSMediaRule).conditionText).matches) continue
      if (rule.type === CSSRule.SUPPORTS_RULE && !CSS.supports((rule as CSSSupportsRule).conditionText)) continue
      if (rule.type === CSSRule.STYLE_RULE) {
        const styleRule = rule as CSSStyleRule
        const template = styleRule.style.getPropertyValue('grid-template-columns')
        if (template && grid.matches(styleRule.selectorText)) columns = template
      }
      const children = (rule as CSSGroupingRule).cssRules
      if (children) readRules(children)
    }
  }
  for (const sheet of Array.from(doc.styleSheets)) {
    // Cross-origin stylesheets cannot be inspected; Quarto's layout bundle
    // is served alongside the chapter, unlike optional external resources.
    if (sheet.href && new URL(sheet.href, doc.baseURI).origin !== doc.location.origin) continue
    try { readRules(sheet.cssRules) } catch (error) {
      console.warn('[html-page] could not read Quarto column layout', error)
      return null
    }
  }
  columns = grid.style.gridTemplateColumns || columns
  if (!columns.includes('[body-content-start]') || !columns.includes('[body-content-end]')) return null

  const originalStyle = grid.getAttribute('style')
  try {
    // Only the flexible outside whitespace is removed for this synchronous
    // measurement. Native minmax tracks reach their authored column/gutter
    // sizes. Restore the exact style before any paint or bridge report.
    grid.style.setProperty('grid-template-columns', columns.replace(/\b(?:\d*\.)?\d+fr\b/g, '0px'), 'important')
    grid.style.setProperty('width', 'max-content', 'important')
    const width = grid.getBoundingClientRect().width
    return Number.isFinite(width) && width > 0 ? Math.ceil(width) : null
  } finally {
    if (originalStyle === null) grid.removeAttribute('style')
    else grid.setAttribute('style', originalStyle)
  }
}

function htmlPageDocumentWidth(iframe: HTMLIFrameElement | null): number | null {
  const doc = iframe?.contentDocument
  if (!doc) return null
  const width = Math.max(
    doc.body?.scrollWidth || 0,
    doc.body?.offsetWidth || 0,
    doc.documentElement?.scrollWidth || 0,
    doc.documentElement?.offsetWidth || 0,
    quartoColumnLayoutWidth(doc) || 0,
  )
  return Number.isFinite(width) && width > 0 ? Math.ceil(width) : null
}

function htmlPageBoundsOnCurrentPage(editor: Editor, shapeId: TLShapeId, nextW: number, nextH: number): Box | null {
  return editor.getCurrentPageShapes()
    .filter((s: any) => s.type === 'html-page')
    .reduce((acc: Box | null, s: any) => {
      const w = s.id === shapeId ? nextW : s.props.w
      const h = s.id === shapeId ? nextH : s.props.h
      const box = new Box(s.x, s.y, w, h)
      return acc ? acc.union(box) : box
    }, null)
}

function getMermaidMeta(shape: TLShape) {
  return (shape.meta as MermaidShapeMeta).tldaMermaid
}

function getGeneratedMermaidShapes(editor: Editor, htmlShapeId: TLShapeId) {
  return Object.values(editor.store.allRecords())
    .filter((record): record is TLShape => isShapeRecord(record) && getMermaidMeta(record)?.htmlShapeId === htmlShapeId)
}

function getCreatedMermaidShapes(editor: Editor, created: TLShape[], htmlShape: HtmlPageShapeRecord, diagram: MermaidDiagramPayload) {
  const scale = htmlShape.props.w / Math.max(1, diagram.docWidth || 800)
  const left = htmlShape.x + (Number(diagram.offsetX) || 0) * scale
  const top = htmlShape.y + (Number(diagram.offsetY) || 0) * scale
  const right = htmlShape.x + htmlShape.props.w
  const bottom = top + Math.max(1200, (Number(diagram.h) || 0) * scale + 1200)

  return created.filter(record => {
    const bounds = editor.getShapePageBounds(record.id)
    if (!bounds) return false
    return (
      bounds.maxX >= left - 24 &&
      bounds.minX <= right + 1200 &&
      bounds.maxY >= top - 24 &&
      bounds.minY <= bottom
    )
  })
}

async function syncMermaidDiagrams(
  editor: Editor,
  htmlShape: HtmlPageShapeRecord,
  diagrams: MermaidDiagramPayload[],
) {
  if (htmlShape.parentId && htmlShape.parentId !== editor.getCurrentPageId()) return

  const currentIds = new Set(diagrams.map(d => d.id))
  const generated = getGeneratedMermaidShapes(editor, htmlShape.id)
  const stale = generated.filter(s => !currentIds.has(String(getMermaidMeta(s)?.diagramId || '')))
  if (stale.length > 0) editor.deleteShapes(stale.map(s => s.id))

  const { createMermaidDiagram } = await import('@tldraw/mermaid')

  for (const diagram of diagrams) {
    const source = String(diagram.source || '').trim()
    if (!diagram.id || !source) continue
    const fingerprint = hashMermaidSource(source)
    const renderKey = `${htmlShape.id}:${diagram.id}:${fingerprint}`
    const existing = getGeneratedMermaidShapes(editor, htmlShape.id)
      .filter(s => getMermaidMeta(s)?.diagramId === diagram.id)
    if (existing.length > 0 && existing.every(s =>
      getMermaidMeta(s)?.fingerprint === fingerprint &&
      getMermaidMeta(s)?.renderVersion === MERMAID_RENDER_VERSION
    )) {
      continue
    }
    if (mermaidRenderInFlight.has(renderKey)) continue
    mermaidRenderInFlight.add(renderKey)
    if (existing.length > 0) editor.deleteShapes(existing.map(s => s.id))

    try {
      const beforeIds = new Set(
        Object.values(editor.store.allRecords())
          .filter(isShapeRecord)
          .map(record => record.id)
      )
      const scale = htmlShape.props.w / Math.max(1, diagram.docWidth || 800)
      const position = {
        x: htmlShape.x + (Number(diagram.offsetX) || 0) * scale,
        y: htmlShape.y + (Number(diagram.offsetY) || 0) * scale,
      }

      await createMermaidDiagram(editor, source, {
        mermaidConfig: {
          flowchart: { nodeSpacing: 32, rankSpacing: 36, padding: 8 },
          state: { nodeSpacing: 32, rankSpacing: 36, padding: 8 },
          mindmap: { padding: 8 },
          sequence: { actorMargin: 28, noteMargin: 12 },
          themeVariables: { fontSize: '8px' },
        },
        blueprintRender: { position, centerOnPosition: false },
      })
      const created = Object.values(editor.store.allRecords())
        .filter((record): record is TLShape => isShapeRecord(record) && !beforeIds.has(record.id))
      const mermaidShapes = getCreatedMermaidShapes(editor, created, htmlShape, diagram)
      if (mermaidShapes.length === 0) {
        console.warn('[html-page] Mermaid diagram produced no in-page TLDraw shapes', diagram.id)
        continue
      }
      for (const createdShape of mermaidShapes) {
        editor.updateShape({
          id: createdShape.id,
          type: createdShape.type,
          meta: {
            ...createdShape.meta,
            tldaMermaid: {
              htmlShapeId: htmlShape.id,
              diagramId: diagram.id,
              fingerprint,
              renderVersion: MERMAID_RENDER_VERSION,
            },
          },
        })
      }
    } catch (error) {
      console.warn('[html-page] Mermaid diagram render failed', error)
      continue
    } finally {
      mermaidRenderInFlight.delete(renderKey)
    }
  }
}

export class HtmlPageShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'html-page' as const
  static override props = {
    w: T.number,
    h: T.number,
    url: T.string,
    source: T.optional(T.string),
  }

  getDefaultProps() {
    return { w: 1041, h: 1000, url: '', source: '' }
  }

  override canEdit = () => false
  override canResize = () => false
  override isAspectRatioLocked = () => true
  override hideRotateHandle = () => true
  override canBind = () => false

  /**
   * Keep the pages near the viewport out of the cull, so their iframes are
   * already loaded when you reach them.
   *
   * Skip: "right now, I change to a slide, and it's just not there." tldraw
   * culls strictly to the viewport, which unmounts the neighbouring pages —
   * and an unmounted shape has no component, so the near-viewport check inside
   * it never runs. That check could not have prefetched anything; this is the
   * gate above it, and `canCull` is where tldraw asks.
   *
   * Same rule as the component's, and for the same reason: a margin of whole
   * pages on each axis. It does not care which way the document runs, and it
   * does not shift when the pages move further apart — a margin in viewports
   * would have, and did when slides went to half a slide apart.
   */
  override canCull = (shape: any) => !pageOrArrangementNearViewport(this.editor, shape, PREFETCH_PAGES)

  component(shape: any) {
    // The capture walks its own clone. Loading the canvas and writing decks
    // as well repeats Reveal layout and can starve the clone's navigation reply.
    if (isLinearizeCaptureRequested()) return null
    return <SpatialLodHtmlPage shape={shape} />
  }

  backgroundComponent(shape: any) {
    return <HtmlPageBackground shape={shape} />
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    return <rect width={shape.props.w} height={shape.props.h} rx={2} ry={2} />
  }
}

function SpatialLodHtmlPage({ shape }: { shape: any }) {
  const exporting = useContext(ExportPlayback)
  const editor = useEditor()
  const viewportId = useVisibilityViewportId()
  const fullDetail = useViewportFullDetail()
  const level = useValue(
    `spatial-lod-html-${shape.id}`,
    () => {
      if (fullDetail) return 'full' as const
      if (!viewportId) return deckArrangementLevel(editor, shape, spatialLodLevelForZoom(editor.getZoomLevel()))
      const viewport = getOptionalVisibilityViewport(editor, viewportId)
      if (!viewport) return 'map' as const
      // A clip viewport (annotation viewer, DocView, card, capture) is a
      // reading surface: it draws the page itself, never the mid-zoom sketch.
      // The sketch keeps the same live page underneath, so it saved nothing
      // here, and every reading surface that did not opt out showed grey bars
      // (the DocView and table of contents in 7eecac12a, then slide hovers).
      // Far out, the map placeholder still stands in for the page.
      return spatialLodLevelForZoom(viewport.camera.z) === 'map' ? 'map' as const : 'full' as const
    },
    [editor, shape.id, viewportId, fullDetail],
  )
  if (!exporting && level === 'map') {
    return <HTMLContainer><MapPagePlaceholder shape={shape} /></HTMLContainer>
  }
  // A deck at mid zoom keeps its live page, drawn as a sketch, with the
  // slide cells over it. One tree for both levels, so crossing the zoom
  // threshold never remounts (reloads) the deck.
  const deckSketch = level === 'mid' && String(shape.props.url || '').includes('_tldaDeck=1')
  return (
    <>
      <HtmlPageComponent shape={shape} gestalt={deckSketch} />
      {String(shape.props.url || '').includes('_tldaDeck=1') ? <DeckWalkthrough shape={shape} /> : null}
      {deckSketch ? <DeckMidLevel shape={shape} /> : null}
    </>
  )
}

function MapPagePlaceholder({ shape }: { shape: any }) {
  const doc = useContext(ProjectContext)
  const activate = (event: React.PointerEvent) => {
    if (!shape.meta?.spatialWorldDocument || !doc) return
    stopEventPropagation(event)
    const pageIndex = doc.pages.findIndex(page => page.shapeId === shape.id)
    if (pageIndex < 0) return
    if (doc.format === 'slides') {
      window.postMessage({ type: 'tlda-slide-activate', projectName: doc.projectName, index: pageIndex }, '*')
      return
    }
    const page = doc.pages[pageIndex]
    if (!page.presentationLocation) return
    const url = new URL(presentationPath('app', doc.projectName, page.presentationLocation, PAGES_FROM === 'files' ? 'files' : 'docs', documentBase(doc.projectName)), window.location.origin)
    const deckIndex = doc.pages
      .slice(0, pageIndex)
      .filter(candidate => candidate.presentationLocation === page.presentationLocation)
      .length
    url.searchParams.set('slide', String(deckIndex + 1))
    window.location.assign(url.toString())
  }
  return (
    <div
      onPointerDown={activate}
      style={{
        width: shape.props.w,
        height: shape.props.h,
        background: 'color-mix(in srgb, var(--tlda-canvas-background, #f8fafb) 35%, white)',
        boxShadow: 'inset 0 0 0 1px color-mix(in srgb, currentColor 14%, transparent)',
        cursor: shape.meta?.spatialWorldDocument ? 'pointer' : undefined,
      }}
    />
  )
}

function HtmlPageBackground({ shape: _shape }: { shape: any }) {
  return null
}

export { applyIframeDarkMode } from '../iframeTheme'
import { applyIframeDarkMode } from '../iframeTheme'
import { applyIframeCueTrigger } from '../iframeCueTrigger'
import { subscribePref } from '../preferences'

// The deck's mid-zoom look: the bridge draws text as bars and keeps figures,
// so the whole deck reads at a glance (html-injector.mjs, tlda-gestalt).
function applyIframeGestalt(iframe: HTMLIFrameElement, on: boolean) {
  iframe.contentWindow?.postMessage({ type: 'tlda-gestalt', on }, '*')
}

function HtmlPageComponent({ shape: storedShape, gestalt = false }: { shape: any; gestalt?: boolean }) {
  const panel = useContext(PanelContext)
  // The URL a failed page's Retry requested. It is this viewer's alone: a Retry
  // written to the shared shape reloaded every viewer's frame.
  const [retried, setRetried] = useState<PreviewUrl | null>(null)
  const previewUrl = previewShapeUrl(storedShape.id, storedShape.props.url, panel?.heldPreviewUrls, panel?.previewUrls)
  const url = retriedPreviewUrl(previewUrl, retried)
  const shape = url === storedShape.props.url ? storedShape : { ...storedShape, props: { ...storedShape.props, url } }
  const exporting = useContext(ExportPlayback)
  const project = useContext(ProjectContext)
  const editor = useEditor()
  const [isDark, setIsDark] = useState(
    () => document.documentElement.dataset.theme === 'dark'
  )
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const layoutReadyCleanupRef = useRef<(() => void) | null>(null)
  useEffect(() => () => { layoutReadyCleanupRef.current?.() }, [])
  const [frameEpoch, setFrameEpoch] = useState(0)
  // The same page can be drawn twice: on the canvas, and in a doc-view panel's
  // own viewport. Each copy has its own frame and its own folds open or shut,
  // so only the canvas copy speaks for the page's size and layout. Measured on
  // HW4 solutions: with the callouts opened on the canvas, the panel's copy
  // (callouts shut) kept setting the page back to its collapsed height, and
  // the page flipped between 12518 and 14299 every few seconds.
  //
  // But a page parked away from the reader -- a card's document, a chip's --
  // is culled on the canvas: still mounted, `display: none`, so its canvas
  // copy has no layout to report and the page would never get its height.
  // At map zoom the canvas renders a placeholder, not an HTML frame, even
  // when the shape is not culled. Panels speak while no live canvas copy can.
  const viewportId = useVisibilityViewportId()
  const canvasHasLivePage = useValue(
    `html-page-canvas-layout-${shape.id}`,
    () => !editor.getCulledShapes().has(shape.id) && (
      deckArrangementPresented(editor, shape) || spatialLodLevelForZoom(editor.getZoomLevel()) !== 'map'
    ),
    [editor, shape.id],
  )
  const ownsPageLayout = viewportId ? !canvasHasLivePage : canvasHasLivePage
  const ownsPageLayoutRef = useRef(ownsPageLayout)
  ownsPageLayoutRef.current = ownsPageLayout
  // The frame that answers "where is line N" (htmlIframeElements) is the one
  // laid out: the copy that owns the page's layout. Whichever frame loaded last
  // used to win, and a culled canvas copy has no layout, so a card opened at a
  // line stayed at the top and a mark on it recorded no line.
  useEffect(() => {
    const iframe = iframeRef.current
    if (ownsPageLayout && iframe?.contentDocument?.readyState && iframe.contentDocument.readyState !== 'loading') {
      htmlIframeElements.set(shape.id, iframe)
      // Ownership can arrive after this frame's initial report timers finish.
      iframe.contentWindow?.postMessage({ type: 'tlda-request-figures' }, '*')
    }
  }, [ownsPageLayout, shape.id])
  const docLinkHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const docLinkOutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pageLinkHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pageLinkOutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pageLinkHoverSeqRef = useRef(0)
  const measuredGeometryWriterRef = useRef(createMeasuredGeometryWriter())
  const markingDocumentWidthRef = useRef<number | null>(null)

  const detachRglSyncRef = useRef<(() => void) | null>(null)
  const detachCanvasMarksRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const root = document.documentElement
    const syncTheme = () => setIsDark(root.dataset.theme === 'dark')
    syncTheme()
    const observer = new MutationObserver(syncTheme)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    measuredGeometryWriterRef.current = createMeasuredGeometryWriter()
    return subscribeCanPresent(() => {
      measuredGeometryWriterRef.current.resolve({
        permissionKnown: isPresentPermissionKnown(),
        mayWrite: canPresent(),
      })
    })
  }, [shape.id])

  // Register iframe ref for SvgFigureShape to send transform messages
  useEffect(() => {
    const iframe = iframeRef.current
    return () => {
      // Only this copy's own frame: another copy may still be showing the page.
      if (htmlIframeElements.get(shape.id) === (iframeRef.current ?? iframe)) htmlIframeElements.delete(shape.id)
      detachRglSyncRef.current?.()
      detachRglSyncRef.current = null
      detachCanvasMarksRef.current?.()
      detachCanvasMarksRef.current = null
    }
  }, [shape.id])

  useEffect(() => installHtmlNavigationHistory(editor), [editor])

  // Iframes are pointer-events:none by default so TLDraw tools work normally.
  // Browse/text-select modes keep HTML clicks and text selection active; the
  // injected bridge reroutes canvas-navigation gestures by event type.
  // A deck genuinely has fragments and a wheel-capture overlay — that is a real
  // feature of reveal.js decks, not an assumption about how pages are laid out,
  // so it stays a property of the document. It is deliberately NOT used by the
  // prefetch predicate below, which is pure geometry.
  const isSlide = shape.props.url?.includes('_tldaDeck=1') || shape.props.url?.includes('_tldaH=')
  // Each slide's frame, drawn out here in canvas space. The deck's own
  // .scroll-page outline cannot do it: the iframe viewport is exactly
  // strip-sized, so that outline falls outside the viewport and clips on
  // every outer edge. These rects are the same layout the bridge applies,
  // stored when the deck reports its extent.
  const [deckFrameRects, setDeckFrameRects] = useState<DeckSlideRect[] | null>(null)
  const isDeckShape = shape.props.url?.includes('_tldaDeck=1') === true
  // A rebuilt deck re-reports its extent and the handler below refreshes the
  // rects; a shape whose URL stops being a deck never reports again, so the
  // frames clear on any URL change rather than leave old rects on new
  // content. The render gate below is the second half: stale rects never
  // paint on a non-deck URL even between the change and this effect.
  useEffect(() => { setDeckFrameRects(null) }, [shape.props.url])
  const isInActiveViewport = useIsInViewport(shape.id)
  const isTemporaryMarkdownColumn = shape.meta?.temporaryMarkdownColumn === true
  const isTextSelectTool = useValue('text-select-tool', () =>
    editor.getCurrentToolId() === 'text-select', [editor])
  const isBrowseTool = useValue('browse-tool', () =>
    editor.getCurrentToolId() === 'select', [editor])
  // A page can declare that it has nothing to interact with. Skip: "on a slide
  // by slide basis, some slides are just inert, and we may as well have the
  // ability to say so."
  //
  // It has to be honoured HERE, by the parent, and that is the whole point.
  // HTML's own `inert` makes a subtree non-interactive *within its document*, so
  // an inert body inside the iframe would swallow the touch and do nothing with
  // it — the event still belongs to the iframe's document and still never
  // reaches the canvas. Only `pointer-events: none` on the iframe ELEMENT lets
  // the gesture through to the classifier, and only the parent can set that. So
  // the page declares, and we act on the declaration out here.
  //
  // Accepts the platform's word (`inert` on <html> or <body>) or the equivalent
  // class, since a Quarto deck sets a body class more easily than an attribute.
  // One classifier reads the fingers wherever they land — canvas or inside a
  // page. These carry the in-page gesture between messages.
  const touchInterpreterRef = useRef<GestureInterpreter | null>(null)
  const isPinchingRef = useRef(false)
  const scaleOffsetRef = useRef(1)
  const lastOriginRef = useRef({ x: 0, y: 0 })

  const [isPageInert, setIsPageInert] = useState(false)
  const [docHealth, setDocHealth] = useState<DocHealthReport | null>(null)
  const readPageInert = useCallback((iframe: HTMLIFrameElement | null) => {
    try {
      const doc = iframe?.contentDocument
      if (!doc) return
      const root = doc.documentElement
      const body = doc.body
      setIsPageInert(
        !!(
          root?.hasAttribute('inert') ||
          body?.hasAttribute('inert') ||
          root?.classList.contains('tlda-inert') ||
          body?.classList.contains('tlda-inert')
        )
      )
    } catch {
      // Unreadable document: leave it interactive, which is today's behaviour.
      // A page we cannot read cannot have declared anything.
    }
  }, [])

  const iframeActive = isTextSelectTool || isBrowseTool
  const iframePointerActive = iframeActive && !isPageInert

  // An inert page keeps `pointer-events: none`, so every touch — including one
  // finger — reaches the canvas and pinch-to-zoom works. That is the whole
  // reason the marker exists and it must not change.
  //
  // The cost is that a tap inside the page reaches nothing, Reveal's own
  // controls included. It cannot be fixed by letting the iframe take the touch
  // once a second finger arrives: a touch is bound to the element it started
  // on, so by the time two fingers exist both already belong to whoever got
  // the first. Flipping earlier means flipping on the first finger, which is
  // the tap we are trying to keep.
  //
  // So the tap is carried the other way. The canvas already has the touch; if
  // it turns out to be a tap rather than a gesture, hand that one point to the
  // page as a click. Multi-touch never comes near this.
  const tapStart = useRef<{ x: number; y: number; t: number } | null>(null)
  const onInertPointerDown = useCallback((e: React.PointerEvent) => {
    tapStart.current = e.isPrimary ? { x: e.clientX, y: e.clientY, t: Date.now() } : null
  }, [])
  const onInertPointerUp = useCallback((e: React.PointerEvent) => {
    const start = tapStart.current
    tapStart.current = null
    if (!start || !e.isPrimary) return
    // A tap, not a drag and not the tail of a pinch.
    if (Date.now() - start.t > 400) return
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) return

    const iframe = iframeRef.current
    const doc = iframe?.contentDocument
    if (!iframe || !doc) return
    const rect = iframe.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    // Screen px to the iframe's own CSS px: the shape is scaled by the camera,
    // the iframe's internal viewport is not.
    const x = (e.clientX - rect.left) * (iframe.clientWidth / rect.width)
    const y = (e.clientY - rect.top) * (iframe.clientHeight / rect.height)
    try {
      const target = doc.elementFromPoint(x, y)
      if (target instanceof doc.defaultView!.HTMLElement) {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
          target.dispatchEvent(new doc.defaultView!.MouseEvent('click', {
            bubbles: true,
            cancelable: true,
            view: doc.defaultView,
            button: e.button,
            metaKey: e.metaKey,
            ctrlKey: e.ctrlKey,
            shiftKey: e.shiftKey,
            altKey: e.altKey,
            clientX: x,
            clientY: y,
          }))
        } else {
          target.click()
        }
      }
    } catch {
      // Unreadable document: nothing to hand the tap to.
    }
  }, [])

  // Viewport gating: render the iframe when the page is near the viewport, on
  // both axes, with the margin measured in PAGES.
  //
  // Skip: "I think you need to change the prefetch window or maybe prefetch
  // doesn't run because of the direction. Because, like, right now, I change to
  // a slide, and it's just not there."
  //
  // Both of his candidates were the same mistake. This used to sniff `isSlide`
  // out of the URL and then branch: a vertical gate that ran FIRST and returned
  // early, plus a horizontal one only decks reached — so the axis a document
  // runs along decided whether prefetch happened at all. And the margin was
  // measured in viewport multiples, which means it silently shrinks when pages
  // move further apart. Slides had just gone from 32 apart to half a slide, so
  // the same multiple covered a third fewer of them.
  //
  // A page's own size is the unit that makes both go away: PREFETCH_PAGES pages
  // either side, on each axis, whichever way the document runs and however far
  // apart its pages sit. No document type, no early return, nothing to retune
  // when the spacing changes.
  // A deck's Preview and Writing arrangements count as one: switching between
  // them keeps both frames live instead of reloading the one switched to.
  //
  // A clip viewport (annotation viewer, DocView, card) prefetches around what
  // IT shows, not around the main canvas, and draws one arrangement only. Asking
  // the main viewport here put a deck's Writing copy into every slide preview
  // opened from the Writing layout: a second full deck loaded, unseen, on each
  // open (the copy is where the main view is looking, not where the preview is).
  const isNearOwnViewport = useValue('near-viewport-' + shape.id + (viewportId ?? ''),
    () => pageNearItsViewport(editor, shape, PREFETCH_PAGES, viewportId ? visibilityViewportPageBounds(editor, viewportId) : undefined),
    [editor, viewportId, shape.id, shape.x, shape.y, shape.props.w, shape.props.h])
  const isNearViewport = isTemporaryMarkdownColumn || isInActiveViewport || isNearOwnViewport
  // ONE PAGE WHEN THE ROUTE NAMES ONE. An app route to a page of a book
  // (`/docs/<project>/app/<page>`) aims the camera at that page, and every
  // other page of the document still sits beside it in the strip, so the
  // neighbour renders in the margin. Skip, 2026-10-14, opening a homework to
  // mark it: "why the fuck am i looking at two homeworks side by side". A page
  // the route did not name renders nothing; it keeps its place in the room.
  // The same matcher the document uses to find the routed page.
  const routedElsewhere = !exporting && APP_ROUTE?.location
    ? !presentationLocationMatchesPage(APP_ROUTE, shape.props.source, shape.props.url)
    : false

  // Send dark mode state to iframe content (semantic dark mode, no CSS invert)
  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    applyIframeDarkMode(iframe, isDark)
  }, [isDark])

  // How this viewer's cues step, for this page's format; a change applies at once.
  const cueFormat = isSlide ? 'slides' : 'chapters'
  useEffect(() => {
    const apply = () => { if (iframeRef.current) applyIframeCueTrigger(iframeRef.current, cueFormat) }
    apply()
    return subscribePref(apply)
  }, [cueFormat])

  const gestaltRef = useRef(gestalt)
  gestaltRef.current = gestalt
  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    applyIframeGestalt(iframe, gestalt)
  }, [gestalt])

  // The shape URL whose load produced a server error body instead of a
  // document, or null when the frame holds a document (or nothing has loaded
  // yet). Set from the load event, which fires for HTTP errors too. The
  // failure belongs to the URL that produced it: it is derived against the
  // current URL at render, so any URL change — the next rebuild's reload, a
  // retry — clears the placeholder with no effect to keep in sync.
  const [failedForUrl, setFailedForUrl] = useState<string | null>(null)
  const loadFailed = failedForUrl !== null && failedForUrl === shape.props.url

  // Also send on iframe load
  // `swapped`: the load was the frame controller's swap, which placed it itself.
  const handleIframeLoad = useCallback((swapped = false) => {
    const iframe = iframeRef.current
    if (!iframe?.contentWindow) return
    // A missing file loads "successfully" as far as the frame is concerned:
    // the 404 JSON body becomes the frame's whole document. Convert it to a
    // named placeholder here, where the load is observed, rather than letting
    // the raw body paint as the page.
    if (isFailedDocumentLoad(iframe)) {
      setFailedForUrl(shape.props.url || null)
    } else {
      setFailedForUrl(null)
    }
    // A reload of the document on screen that the controller did not place
    // gets the reader's step replayed into it (src/deckFramePlace.ts). A URL
    // naming a different document is a navigation and replays nothing.
    noteDeckFrameLoaded(shape.id, iframe.contentWindow, iframe.getAttribute('src') || shape.props.url || '', swapped, ownsPageLayoutRef.current)
    // Registers the element AND releases anyone waiting for this document — the
    // reload path needs to know its own navigation finished, not merely that
    // some load happened. A failed load finished too: holding its waiters to
    // the bound would stall every remap behind a document that already answered.
    layoutReadyCleanupRef.current?.()
    layoutReadyCleanupRef.current = noteHtmlIframeLoaded(shape.id, iframe, ownsPageLayoutRef.current)
    readPageInert(iframe)
    applyIframeDarkMode(iframe, isDark)
    applyIframeCueTrigger(iframe, isSlide ? 'slides' : 'chapters')
    applyIframeGestalt(iframe, gestaltRef.current)
    // Bind any rgl WebGL figures in this deck to the shared orientation props.
    // Runs on every load, including the remount that follows the viewport-gated
    // teardown below — that remount is why a figure would otherwise silently
    // return to its render-time orientation mid-session.
    detachRglSyncRef.current?.()
    detachRglSyncRef.current = attachRglFigureSync(editor, shape.id, iframe)
    // Canvas-marks resolver (Berkeley warm-up): self-scoping, a no-op on any
    // page without the exercise cell. Same remount rationale as rgl above.
    detachCanvasMarksRef.current?.()
    detachCanvasMarksRef.current = attachCanvasMarksInput(editor, shape.id, iframe)
  }, [isDark, shape.id, shape.props.url, editor, readPageInert])

  // Listen for height reports from iframe content
  // Read current height from the store (not the closure) to avoid stale delta calculations
  // when multiple postMessages arrive between React re-renders
  useEffect(() => {
    // A navigation's second pass (after its document is opened, or after the
    // book names the project that owns its file) goes straight back into this
    // handler as though this copy's own frame had sent it. Posting it through
    // `window` instead lands with the parent as its source, and the own-frame
    // check below drops it -- which, from c8f9b3236 until this, left every
    // opened cross-project document unscrolled to its anchor.
    const renavigate = (data: Record<string, unknown>) =>
      handler(new MessageEvent('message', { data, source: iframeRef.current?.contentWindow ?? null }))
    const handler = (e: MessageEvent) => {
      // A DocView is another viewport of this deck. Mirror the canonical
      // frame's confirmed fragment state, so the clicker advances the copy
      // the writer can actually see as well as the canvas behind the HUD.
      if (viewportId && iframeRef.current?.closest('.fleet-docview[data-document-view="true"]') &&
          e.data?.type === 'tlda-fragment-state' && e.data.shapeId === shape.id &&
          e.source === slideIframe(shape.id)?.contentWindow && e.source !== iframeRef.current?.contentWindow) {
        iframeRef.current?.contentWindow?.postMessage({
          type: 'tlda-fragment-goto', indexh: e.data.indexh, indexv: e.data.indexv, current: e.data.current,
        }, '*')
        return
      }
      // Only this copy's own frame speaks to it. Every frame showing this page
      // posts under the same shape id, so the id alone let each copy act on
      // the other's reports.
      if (e.source && iframeRef.current?.contentWindow && e.source !== iframeRef.current.contentWindow) return
      if (!ownsPageLayout && (
        e.data?.type === 'tlda-resize'
        || e.data?.type === 'tlda-headings'
        || e.data?.type === 'tlda-scrolly-regions'
        || e.data?.type === 'tlda-figures'
        || e.data?.type === 'tlda-mermaid-diagrams'
      )) return
      const htmlDocLinkBounds = () => {
        if (e.data?.shapeId !== shape.id) return null
        const current = editor.store.get(shape.id)
        if (!isHtmlPageShapeRecord(current)) return null
        const rect = e.data?.rect
        const docSize = e.data?.docSize
        if (!rect || typeof rect.offsetTop !== 'number') return null
        const docWidth = typeof docSize?.width === 'number' && docSize.width > 0 ? docSize.width : 800
        const scale = current.props.w / docWidth
        const linkH = Math.max(16, (typeof rect.height === 'number' ? rect.height : 16) * scale)
        const y = current.y + rect.offsetTop * scale
        const x = current.x + (typeof rect.offsetLeft === 'number' ? rect.offsetLeft : 0) * scale
        const w = Math.max(80, (typeof rect.width === 'number' ? rect.width : 80) * scale)
        const minH = current.props.h * 0.18
        const h = Math.max(minH, linkH * 8)
        return {
          current,
          scale,
          bounds: {
            x: current.x,
            y: Math.max(current.y, y - h / 2),
            w: current.props.w,
            h: Math.min(h, current.y + current.props.h - Math.max(current.y, y - h / 2)),
          },
          linkCenter: { x: x + w / 2, y: y + linkH / 2 },
        }
      }
      const htmlDocLinkLabel = () => {
        const text = String(e.data?.text || '').trim()
        const line = e.data?.refLine ? `:${e.data.refLine}` : ''
        return text || e.data?.refLabel || (e.data?.refFile ? `${String(e.data.refFile).split('/').pop()}${line}` : 'reference')
      }
      const clearPageLinkHover = (hideViewer = false) => {
        pageLinkHoverSeqRef.current += 1
        if (pageLinkHoverTimerRef.current) {
          clearTimeout(pageLinkHoverTimerRef.current)
          pageLinkHoverTimerRef.current = null
        }
        if (pageLinkOutTimerRef.current) {
          clearTimeout(pageLinkOutTimerRef.current)
          pageLinkOutTimerRef.current = null
        }
        if (hideViewer) hideSlide()
      }
      const topLevelChipRect = () => {
        const iframe = iframeRef.current
        const rect = e.data?.rect
        if (!iframe || !rect) return undefined
        const iframeRect = iframe.getBoundingClientRect()
        const scale = iframe.offsetWidth ? iframeRect.width / iframe.offsetWidth : 1
        return {
          left: iframeRect.left + rect.left * scale,
          top: iframeRect.top + rect.top * scale,
          right: iframeRect.left + rect.right * scale,
          bottom: iframeRect.top + rect.bottom * scale,
          width: rect.width * scale,
          height: rect.height * scale,
        }
      }
      if (e.data?.type === 'tlda-page-link-hover') {
        if (e.data.shapeId && e.data.shapeId !== shape.id) return
        if (!eyeTriggerOpens(e.data.eyeTrigger, linkPreviewMode())) return
        clearPageLinkHover(false)
        const seq = pageLinkHoverSeqRef.current
        const chipRect = topLevelChipRect()
        if (!chipRect) return
        const targetPath = typeof e.data.targetPath === 'string' ? e.data.targetPath : null
        const anchor = typeof e.data.anchor === 'string' ? e.data.anchor : null
        if (!anchor && !targetPath?.startsWith('/docs/')) return
        pageLinkHoverTimerRef.current = setTimeout(() => {
          pageLinkHoverTimerRef.current = null
          void (async () => {
            const sourceShape = editor.store.get(shape.id) as HtmlPageShapeRecord | undefined
            const sourceUrl = sourceShape?.props?.url || shape.props.url || null
            const needsBook = Boolean(targetPath && !/^\/docs\//i.test(targetPath))
            const collections = needsBook ? await bookMembershipForLinks() : []
            if (pageLinkHoverSeqRef.current !== seq) return
            const href = resolvePageLinkPreviewHref(targetPath, anchor, sourceUrl, collections)
            if (!href) return
            await showAnySlidePreview(href, chipRect, 'html-page-link', () => pageLinkHoverSeqRef.current === seq)
          })()
        }, eyeOpenDelayMs(e.data.eyeTrigger, 300))
        return
      }
      if (e.data?.type === 'tlda-page-link-out') {
        if (e.data?.shapeId && e.data.shapeId !== shape.id) return
        pageLinkHoverSeqRef.current += 1
        if (pageLinkHoverTimerRef.current) {
          clearTimeout(pageLinkHoverTimerRef.current)
          pageLinkHoverTimerRef.current = null
        }
        if (pageLinkOutTimerRef.current) {
          clearTimeout(pageLinkOutTimerRef.current)
          pageLinkOutTimerRef.current = null
        }
        const iframe = iframeRef.current
        const iframeRect = iframe?.getBoundingClientRect()
        const scale = iframe && iframeRect && iframe.offsetWidth ? iframeRect.width / iframe.offsetWidth : 1
        const screenX = iframeRect && typeof e.data.clientX === 'number'
          ? iframeRect.left + e.data.clientX * scale
          : null
        const screenY = iframeRect && typeof e.data.clientY === 'number'
          ? iframeRect.top + e.data.clientY * scale
          : null
        if (screenX !== null && screenY !== null) {
          const under = document.elementFromPoint(screenX, screenY)
          if (under && typeof under.closest === 'function' && under.closest('.annotation-viewer')) {
            return
          }
        }
        pageLinkOutTimerRef.current = setTimeout(() => {
          pageLinkOutTimerRef.current = null
          if (document.querySelector('.annotation-viewer:hover')) return
          hideSlide()
        }, 120)
        return
      }
      if (e.data?.type === 'tlda-pointerdown') {
        if (e.data?.shapeId && e.data.shapeId !== shape.id) return
        clearPageLinkHover(true)
        return
      }
      const clearDocLinkTimers = () => {
        if (docLinkHoverTimerRef.current) {
          clearTimeout(docLinkHoverTimerRef.current)
          docLinkHoverTimerRef.current = null
        }
        if (docLinkOutTimerRef.current) {
          clearTimeout(docLinkOutTimerRef.current)
          docLinkOutTimerRef.current = null
        }
      }
      const showHtmlDocLinkViewer = (mapped: NonNullable<ReturnType<typeof htmlDocLinkBounds>>) => {
        const owner = isDeviceReady() ? { userId: getHumanId() || '', deviceId: getDeviceId() || '' } : null
        const chipRect = topLevelChipRect()
        if (!owner?.userId || !owner.deviceId || !chipRect) return
        const label = htmlDocLinkLabel()
        const refKey = String(e.data?.refLabel || e.data?.refFile || label)
        const lineKey = String(e.data?.refLine ?? Math.round(mapped.bounds.y))
        dispatchManagedAnnotationViewerRequest({
          surfaceKey: `${shape.id}:html-doc-link:${refKey}:${lineKey}`,
          bounds: mapped.bounds,
          shapeIds: [shape.id],
          label,
          chipRect,
          owner,
          source: `${shape.id}:html-doc-link`,
          viewport: { w: window.innerWidth, h: window.innerHeight },
        })
      }
      if (e.data?.type === 'tlda-doc-link-hover') {
        if (e.data?.shapeId && e.data.shapeId !== shape.id) return
        if (!eyeTriggerOpens(e.data.eyeTrigger, linkPreviewMode())) return
        clearDocLinkTimers()
        docLinkHoverTimerRef.current = setTimeout(() => {
          docLinkHoverTimerRef.current = null
          const mapped = htmlDocLinkBounds()
          if (!mapped) return
          showHtmlDocLinkViewer(mapped)
        }, 300)
        return
      }
      if (e.data?.type === 'tlda-doc-link-out') {
        if (e.data?.shapeId !== shape.id) return
        clearDocLinkTimers()
        docLinkOutTimerRef.current = setTimeout(() => {
          docLinkOutTimerRef.current = null
          if (document.querySelector('.annotation-viewer:hover')) return
          hideSlide()
        }, 120)
        return
      }
      if (e.data?.type === 'tlda-doc-link-click') {
        clearDocLinkTimers()
        const mapped = htmlDocLinkBounds()
        if (!mapped) return
        const dvShape = activeFleetDocview(editor)
        if (dvShape) {
          const pageBounds = mapped.current
          const pdfScale = pageBounds.props.h / PDF_HEIGHT
          const yTop = Math.max(0, Math.round((mapped.bounds.y - pageBounds.y) / pdfScale))
          const yBottom = Math.max(yTop + 1, Math.round((mapped.bounds.y + mapped.bounds.h - pageBounds.y) / pdfScale))
          updateFleetDocview(editor, dvShape, {
            mode: 'manual',
            label: e.data?.refLabel || '',
            page: 1,
            yTop,
            yBottom,
            title: htmlDocLinkLabel(),
          })
        }
        showHtmlDocLinkViewer(mapped)
        return
      }
      if (e.data?.type === 'tlda-touches') {
        if (e.data.shapeId !== shape.id) return
        const iframe = iframeRef.current
        const rect = iframe?.getBoundingClientRect()
        if (!iframe || !rect || !iframe.offsetWidth) return
        // Frame CSS px to screen px, off the same rect the wheel path uses.
        const s = rect.width / iframe.offsetWidth
        const pts = (e.data.points || []).map((p: { id: number; x: number; y: number }) => ({
          id: p.id,
          x: rect.left + p.x * s,
          y: rect.top + p.y * s,
        }))

        const interpreter = (touchInterpreterRef.current ||= new GestureInterpreter())
        // The interpreter lives in this window, so its clock must too. An iframe's
        // performance timeline restarts when that frame reloads; feeding that
        // timestamp into the surviving parent interpreter can move time backwards
        // and turn a pending deflation into an enormous scale step.
        const frame = interpreter.update(pts, performance.now())
        const { zoomSpeed } = editor.getCameraOptions()

        if (frame.count < 2) {
          if (isPinchingRef.current) {
            isPinchingRef.current = false
            interpreter.end()
            const zoom = editor.getZoomLevel()
            editor.dispatch({
              type: 'pinch', name: 'pinch_end',
              point: { x: lastOriginRef.current.x, y: lastOriginRef.current.y, z: zoom },
              delta: { x: 0, y: 0 },
              shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false,
            })
          }
          return
        }

        lastOriginRef.current = { x: frame.origin.x, y: frame.origin.y }

        if (!isPinchingRef.current) {
          isPinchingRef.current = true
          scaleOffsetRef.current = editor.getZoomLevel() ** (1 / zoomSpeed)
          editor.dispatch({
            type: 'pinch', name: 'pinch_start',
            point: { x: frame.origin.x, y: frame.origin.y, z: editor.getZoomLevel() },
            delta: { x: 0, y: 0 },
            shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false,
          })
          return
        }

        // Only a reading of "zooming" moves the zoom. A drag whose fingers
        // splayed a little stays a drag — the same rule the canvas follows,
        // because it is the same classifier.
        let zoom: number
        if (frame.kind === 'zooming') {
          const baseZoom = editor.getBaseZoom()
          const { zoomSteps } = editor.getCameraOptions()
          const min = (zoomSteps[0] * baseZoom) ** (1 / zoomSpeed)
          const max = (zoomSteps[zoomSteps.length - 1] * baseZoom) ** (1 / zoomSpeed)
          scaleOffsetRef.current = Math.min(max, Math.max(min, scaleOffsetRef.current * frame.scale))
          zoom = scaleOffsetRef.current ** zoomSpeed
        } else {
          scaleOffsetRef.current = editor.getZoomLevel() ** (1 / zoomSpeed)
          zoom = editor.getZoomLevel()
        }

        editor.dispatch({
          type: 'pinch', name: 'pinch',
          point: { x: frame.origin.x, y: frame.origin.y, z: zoom },
          // Already screen px: the points were converted before the interpreter
          // ever saw them, so its pan is in screen px too.
          delta: { x: frame.pan.x, y: frame.pan.y },
          shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false,
        })
        return
      }
      if (e.data?.type === 'tlda-wheel') {
        if (e.data.shapeId !== shape.id) return
        // Forward wheel events from this iframe bridge directly to TLDraw's editor.dispatch
        // (synthetic DOM WheelEvents don't reach @use-gesture's internal handler).
        const { deltaX, deltaY, ctrlKey, metaKey } = e.data
        const iframe = iframeRef.current
        const iframeRect = iframe?.getBoundingClientRect()
        // A position inside an iframe is measured in that frame's own CSS pixels —
        // a transform on an ancestor is invisible from inside — while TLDraw's
        // wheel event speaks screen pixels of the top-level document. This is the
        // only side that can see both, so convert here, off the same rect either
        // way so the point and the delta land in one coordinate system.
        const scale = iframeRect && iframe?.offsetWidth ? iframeRect.width / iframe.offsetWidth : 1
        // The anchor is a position, so it always converts. The delta is not always
        // a position: the bridge's touch path derives it from clientX and it is a
        // distance in frame pixels, but a wheel delta is a device unit no transform
        // ever touched. The bridge says which one it sent.
        const deltaScale = e.data.deltaInFramePx ? scale : 1
        const point = typeof e.data.clientX === 'number' && typeof e.data.clientY === 'number' && iframeRect
          ? new Vec(iframeRect.left + e.data.clientX * scale, iframeRect.top + e.data.clientY * scale)
          : new Vec(editor.inputs.currentScreenPoint.x, editor.inputs.currentScreenPoint.y)
        // Negate deltas: browser wheel deltaY>0 = scroll down, but TLDraw's
        // internal convention (from @use-gesture) uses negative = pan down.
        editor.dispatch({
          type: 'wheel',
          name: 'wheel',
          delta: new Vec(-(deltaX || 0) * deltaScale, -(deltaY || 0) * deltaScale, 0),
          point,
          shiftKey: false,
          altKey: false,
          ctrlKey: !!ctrlKey,
          metaKey: !!metaKey,
          accelKey: !!(ctrlKey || metaKey),
        })
        return
      }
      if (e.data?.type === 'tlda-text-selection' && e.data.shapeId === shape.id) {
        recordHtmlTextSelection(e.data)
        return
      }
      if (e.data?.type === 'tlda-navigate') {
        if (e.data.shapeId && e.data.shapeId !== shape.id) return
        clearPageLinkHover(true)
        const navMsgKey = `navigate::${e.data.shapeId ?? ''}::${e.data.targetFile ?? ''}::${e.data.targetPath ?? ''}::${e.data.anchor ?? ''}::${e.data.__tldaOpened ? 1 : 0}::${e.data.__tldaBookResolved ? 1 : 0}`
        if (!navigateDedupe.shouldHandle(navMsgKey)) return
        const workspaceHref = workspaceLinkHref(e.data.targetPath, e.data.anchor)
        if (workspaceHref) {
          window.open(workspaceHref, '_blank')
          return
        }
        // Route navigation from iframe links to camera movement + anchor scroll.
        const sourceShape = editor.store.get(shape.id) as any
        const isTemporaryMarkdownNavigation = !!sourceShape?.meta?.temporaryMarkdownColumn
        const allHtmlShapes = Object.values(editor.store.allRecords())
          .filter((r: any) => r.typeName === 'shape' && r.type === 'html-page') as any[]
        const candidateHtmlShapes = isTemporaryMarkdownNavigation
          ? allHtmlShapes.filter((s: any) => s.parentId === sourceShape?.parentId)
          : allHtmlShapes
        const anchor = typeof e.data.anchor === 'string' ? e.data.anchor.replace(/^#/, '').replace(/^\/+/, '') || null : null
        const targetShape: any = findNavigateTargetShape(
          candidateHtmlShapes,
          e.data.targetFile ?? null,
          e.data.shapeId ?? null,
          e.data.targetPath ?? null,
        )
        if (!targetShape) {
          // A document of this project that has no shape on the canvas yet —
          // which, now that a linked document is not a page of this one, is the
          // ordinary case for following a link. It is created and placed exactly
          // the way clicking a Markdown chip in chat creates and places one:
          // the same call, so it lands away from the reader by the same rule and
          // shows up in the Project tab by the same meta. Skip, 2026-08-13
          // 01:57 EDT: "Suppose I had a fucking document with no links
          // whatsoever. And then I fucking clicked a fucking markdown file in
          // chat. That would create a document somewhere on the fucking canvas
          // far away from where I fucking am, and it would go in the fucking
          // project tab. Why the fuck is this any different?"
          if (e.data.__tldaOpened) {
            // The document was created and the target still matches nothing.
            // Say so: a navigation that dies here used to be silent, which is
            // how broken links stayed invisible for days.
            console.warn('[tlda-navigate] target still unresolved after open', {
              targetFile: e.data.targetFile ?? null,
              targetPath: e.data.targetPath ?? null,
              anchor: e.data.anchor ?? null,
              shapeId: e.data.shapeId ?? null,
            })
            showNavigateToast(editor, shape.id,
              `Opened the document, but "${e.data.targetFile ?? e.data.targetPath ?? 'that link'}" still matches nothing on this canvas.`)
            return
          }
          const targetPath = typeof e.data.targetPath === 'string' ? e.data.targetPath : ''
          const projectDoc = targetPath.split('?', 1)[0].match(/^\/docs\/([^/]+)\/(.+\.html)$/)
          if (!projectDoc && !e.data.__tldaBookResolved) {
            // A course-relative link to another book member. Ask the book which
            // project owns the file, then navigate again with that document's
            // path so the open below handles it; see bookMemberLinkPath.
            void bookMembershipForLinks().then(collections => {
              const memberPath = bookMemberLinkPath(targetPath, sourceShape?.props?.url, collections)
              renavigate({ ...e.data, ...(memberPath ? { targetPath: memberPath } : {}), __tldaBookResolved: true })
            })
            return
          }
          if (!projectDoc) {
            console.warn('[tlda-navigate] no shape matches link target', {
              targetFile: e.data.targetFile ?? null,
              targetPath: e.data.targetPath ?? null,
              anchor: e.data.anchor ?? null,
              shapeId: e.data.shapeId ?? null,
            })
            // Said on the surface, not just the console: a click that does
            // nothing is indistinguishable from a broken app. The path knows
            // the target and that nothing matches it — including that a .qmd
            // href survived the build, which is what an unbuilt link target
            // leaves behind.
            showNavigateToast(editor, shape.id, linkTargetNotFoundMessage(e.data.targetFile ?? e.data.targetPath ?? null, anchor,
              'no open page or project document matches it'))
            return
          }
          const [, encodedProject, encodedFile] = projectDoc
          const outputFile = decodeURIComponent(encodedFile)
          const title = (typeof e.data.targetTitle === 'string' && e.data.targetTitle)
            || outputFile.replace(/\.html$/, '').split('/').pop()
            || outputFile
          void import('./FleetPillShape').then(async ({ createTemporaryMarkdownColumn }) => {
            const place = parseDocPlaceFragment(anchor || '') || { kind: 'slide' as const, slideId: '' }
            const resolved = await resolveSlideFrame(targetPath, place)
            // An embedded Reveal without deck mode is locked to slide one by
            // its bridge. Open decks through their existing canvas mode so the
            // requested slide and fragment can be addressed after they load.
            // That mode is deck mode in Reveal's scroll view, as a project's own
            // deck is opened (slidesLoader): scroll view takes only at
            // initialization, and without it no slide has a box, so the link's
            // place is never found and the deck stays on its title slide.
            const documentUrl = new URL(targetPath, window.location.href)
            if (resolved.deck) {
              documentUrl.searchParams.set('_tldaDeck', '1')
              documentUrl.searchParams.set('view', 'scroll')
            }
            await createTemporaryMarkdownColumn(
              editor,
              editor.getViewportPageBounds().center,
              title,
              '',
              { materializedDoc: decodeURIComponent(encodedProject), materializedFile: outputFile },
              `${documentUrl.pathname}${documentUrl.search}`,
            )
            // The document exists but the place the link names is not in it: it
            // is opened at its start, and the reader is told the link's target
            // was not found, so a broken link never reads like a working one.
            if (linkPlaceMissing(anchor, resolved)) {
              showNavigateToast(editor, shape.id, linkTargetNotFoundMessage(e.data.targetFile ?? outputFile, anchor, resolved.problem))
              // Still go to the document, at its start: the reader followed a
              // link and should see where it leads. A deck already open keeps
              // its slide unless told, so the go below sends it to the start.
              renavigate({ ...e.data, anchor: null, __tldaOpened: true, __tldaDeckStart: resolved.deck === true })
              return
            }
            // Finish the navigation the reader asked for. __tldaOpened means the
            // document has been created once, so a target still missing on the
            // second pass stops rather than opening again.
            renavigate({ ...e.data, __tldaOpened: true })
          })
          return
        }
        // A deck already open: the place the link names may not be in it. Ask the
        // deck, as a newly opened one is asked above, and treat a missing place
        // the same way: say so, and go to the deck at its start.
        if (anchor && !e.data.__tldaOpened && !e.data.__tldaPlaceChecked && String(targetShape.props?.url || '').includes('_tldaDeck=1')) {
          const place = parseDocPlaceFragment(anchor)
          if (place) {
            const deckPath = String(targetShape.props.url).split('?', 1)[0]
            void resolveSlideFrame(deckPath, place).then(resolved => {
              if (!linkPlaceMissing(anchor, resolved)) return renavigate({ ...e.data, __tldaPlaceChecked: true })
              showNavigateToast(editor, shape.id, linkTargetNotFoundMessage(e.data.targetFile ?? deckPath.split('/').pop() ?? null, anchor, resolved.problem))
              renavigate({ ...e.data, anchor: null, __tldaOpened: true, __tldaDeckStart: true })
            })
            return
          }
        }
        // Resolve again as the target loads. Only the first resolved deck place
        // steps its fragments; subsequent geometry reports must not rewind it.
        let deckAddressed = false
        if (e.data.__tldaDeckStart) {
          // The deck's first slide: a deck opened earlier is on whatever slide it
          // was left on, and one just opened may resume. The goto is sent once
          // Reveal can take it; the camera goes to that slide, as it does for a
          // named one, once the slide has a place on the canvas, which can come
          // later.
          let sent = false
          const toStart = () => {
            const reveal = (htmlIframeElements.get(targetShape.id)?.contentWindow as (Window & {
              Reveal?: { isReady?: () => boolean; getSlide?: (h: number, v?: number) => Element | undefined }
            }) | undefined)?.Reveal
            if (!reveal?.isReady?.()) return false
            const fresh = editor.getShape(targetShape.id) as HtmlPageShapeRecord | undefined
            // The slide at h 0 can be a section wrapping the one with an id.
            const start = reveal.getSlide?.(0, 0)
            const firstId = start?.id || start?.querySelector('section[id]')?.id
              || htmlIframeElements.get(targetShape.id)?.contentDocument?.querySelector('.reveal .slides section[id]')?.id
            const position = fresh && firstId ? htmlLinkPosition(editor, fresh, firstId) : null
            if (!sent) sent = goToDeckPlace({ shapeId: targetShape.id, indexh: 0, indexv: 0, step: 0 })
            if (!sent || !fresh || position?.y == null) return false
            editor.centerOnPoint({ x: position.centerX ?? fresh.x + fresh.props.w / 2, y: fresh.y + position.y + editor.getViewportPageBounds().h * 0.35 }, { animation: { duration: 300 } })
            return true
          }
          // Polled, never at once: the move below to the deck's top must not land
          // after the move to its first slide.
          const poll = setInterval(() => { if (toStart()) clearInterval(poll) }, 200)
          setTimeout(() => clearInterval(poll), ANCHOR_RESOLVE_TIMEOUT_MS)
        }
        let targetCenterX = targetShape.x + targetShape.props.w / 2
        const readAnchorY = () => {
          if (!anchor) return null
          const fresh = editor.getShape(targetShape.id) as HtmlPageShapeRecord | undefined
          if (!fresh) return null
          const position = htmlLinkPosition(editor, fresh, anchor)
          if (position?.centerX != null) targetCenterX = position.centerX
          if (position?.deckPlace && !deckAddressed) deckAddressed = goToDeckPlace(position.deckPlace)
          return position?.y ?? null
        }
        // The reader's layout docview takes the click (peek); without one the
        // main view navigates instead (go). A second click on the same link,
        // with no docview interaction in between, commits and goes too.
        // A deck is not peeked: the peek shows it in the docview, which sits
        // behind a deck strip filling the view, so the reader saw nothing move
        // (measured by claude-j7wmaary and again here). A link to a deck goes
        // to it.
        const dvShape = String(targetShape.props?.url || '').includes('_tldaDeck=1') ? undefined : memberLayoutDocview(editor)
        const peekKey = `${targetShape.id}::${anchor ?? ''}`
        const commitPeek = !!dvShape
          && !isTemporaryMarkdownNavigation
          && linkPeekTracker.shouldCommit(String(editor.getCurrentPageId()), peekKey)
        if (commitPeek) linkPeekTracker.clear()
        if (dvShape && !isTemporaryMarkdownNavigation && !commitPeek) {
          let active = true
          let measuring = false
          const showTarget = (anchorY: number | null) => {
            const current = editor.getShape(dvShape.id)
            if (!active || !isFleetDocviewShapeRecord(current)) return
            measuring = true
            try {
              updateFleetDocview(editor, current, {
                mode: 'manual',
                targetShapeId: targetShape.id,
                useFullBounds: anchorY == null,
                yTop: anchorY ?? 0,
                yBottom: anchorY == null ? 0 : targetShape.props.h,
                label: anchor || '',
                title: (typeof e.data.targetTitle === 'string' && e.data.targetTitle)
                  || targetShape.props?.source
                  || '',
              })
            } finally { measuring = false }
          }
          const anchorY = readAnchorY()
          showTarget(anchorY ?? null)
          if (anchor) {
            // Positions measured mid-load go stale (measured: a figure in a
            // loading tabset reported y=5 against a true y=1039), and the
            // bridge re-reports as layout settles — so track changes, not
            // just the null-to-valued transition, but only during this visit.
            // Observe departures synchronously: Back followed by Forward
            // between ticks must not revive an old measurement callback.
            let shown = anchorY ?? null
            const stop = () => {
              active = false
              clearInterval(poll)
              clearTimeout(timeout)
              stopChanges()
              stopDeletes()
            }
            const stopChanges = editor.store.sideEffects.registerAfterChangeHandler('shape', (before, after) => {
              if (after.id !== dvShape.id || measuring) return
              const keys = ['targetShapeId', 'page', 'label', 'yTop', 'yBottom', 'useFullBounds', 'sources'] as const
              if (keys.some(key => (before.props as Record<string, unknown>)[key] !== (after.props as Record<string, unknown>)[key])) stop()
            })
            const stopDeletes = editor.store.sideEffects.registerAfterDeleteHandler('shape', deleted => {
              if (deleted.id === dvShape.id) stop()
            })
            const poll = setInterval(() => {
              if (!active) return
              const resolved = readAnchorY()
              if (resolved == null || resolved === shown) return
              shown = resolved
              showTarget(resolved)
            }, 200)
            const timeout = setTimeout(stop, ANCHOR_RESOLVE_TIMEOUT_MS)
          }
          linkPeekTracker.recordPeek(String(editor.getCurrentPageId()), peekKey)
          if (anchor) {
            postPaneActivationToShapeIframes(targetShape.id, anchor)
            pendingPaneActivations.set(targetShape.id, { anchor, until: Date.now() + PANE_ACTIVATION_RETRY_MS })
          }
          return
        }
        // The place stack records where the reader was, on the path where a
        // navigation actually happens. The branch this came from still had the
        // older `if (!targetShape) return` above; main creates the document
        // instead and returns, so that path is not a departure and never
        // reaches here.
        recordPlaceDeparture(editor)
        recordHtmlNavigationStart(editor)
        const sourceLeftScreen = isTemporaryMarkdownNavigation
          ? editor.pageToScreen({ x: sourceShape.x, y: sourceShape.y }).x
          : null
        if (sourceShape?.meta?.temporaryMarkdownColumn) {
          window.dispatchEvent(new CustomEvent('annotation-viewer-navigation-start', {
            detail: { shapeId: shape.id },
          }))
        }

        const targetPageId = targetShape.parentId as TLPageId
        const pageChanged = !isTemporaryMarkdownNavigation && targetPageId !== editor.getCurrentPageId()
        if (pageChanged) {
          editor.setCurrentPage(targetPageId)
        }

        const centerTarget = () => {
          // Center on anchor or page top
          const vpHeight = editor.getViewportPageBounds().h
          const cx = targetShape.x + targetShape.props.w / 2
          if (anchor) {
            const yOff = readAnchorY()
            // Place heading at ~15% from top (center + 0.35*vh pushes heading up from center)
            const centerOnAnchorY = (y: number | null) => {
              if (y != null) {
                if (isTemporaryMarkdownNavigation && !deckAddressed) {
                  setCameraKeepingDocumentMargin(editor, targetShape, targetShape.y + y, 0.15, sourceLeftScreen)
                } else {
                  editor.centerOnPoint({ x: targetCenterX, y: targetShape.y + y + vpHeight * 0.35 }, { animation: { duration: 300 } })
                }
              } else {
                // Anchor not resolved yet — center on page top, poll for anchor
                if (isTemporaryMarkdownNavigation) {
                  setCameraKeepingDocumentMargin(editor, targetShape, targetShape.y, 0.2, sourceLeftScreen)
                } else {
                  editor.centerOnPoint({ x: cx, y: targetShape.y + vpHeight * 0.3 }, { animation: { duration: 300 } })
                }
              }
              recordHtmlNavigationEnd(editor)
            }
            centerOnAnchorY(yOff ?? null)
            // Positions measured mid-load go stale (measured: a figure in a
            // loading tabset reported y=5 against a true y=1039), and the
            // bridge re-reports as layout settles — so re-center when the
            // value arrives or changes. Once only: unlike the docview peek,
            // repeated camera corrections would yank a reader who has started
            // scrolling.
            const shown = yOff ?? null
            const shownCenterX = targetCenterX
            const poll = setInterval(() => {
              const yOff2 = readAnchorY()
              if (yOff2 == null || (yOff2 === shown && targetCenterX === shownCenterX)) return
              clearInterval(poll)
              const fresh = editor.store.get(targetShape.id) as any
              if (fresh) {
                const vph = editor.getViewportPageBounds().h
                if (isTemporaryMarkdownNavigation && !deckAddressed) {
                  setCameraKeepingDocumentMargin(editor, fresh, fresh.y + yOff2, 0.15, sourceLeftScreen)
                } else {
                  editor.centerOnPoint({ x: targetCenterX, y: fresh.y + yOff2 + vph * 0.35 }, { animation: { duration: 300 } })
                }
              }
            }, 200)
            setTimeout(() => clearInterval(poll), ANCHOR_RESOLVE_TIMEOUT_MS)
          } else {
            if (isTemporaryMarkdownNavigation) {
              setCameraKeepingDocumentMargin(editor, targetShape, targetShape.y, 0.2, sourceLeftScreen)
            } else {
              editor.centerOnPoint({ x: cx, y: targetShape.y + vpHeight * 0.3 }, { animation: { duration: 300 } })
            }
            recordHtmlNavigationEnd(editor)
          }
        }
        // A page switch restores its saved camera after setCurrentPage. Let
        // that finish before applying the navigation target.
        if (pageChanged) setTimeout(centerTarget, 100)
        else centerTarget()
        return
      }
      if (e.data?.type === 'tlda-navigate-rel') {
        if (e.data.shapeId && e.data.shapeId !== shape.id) return
        // Prev/next chapter navigation from footer links
        const sourceShape = editor.store.get(shape.id) as any
        const isTemporaryMarkdownNavigation = !!sourceShape?.meta?.temporaryMarkdownColumn
        if (isTemporaryMarkdownNavigation) {
          const samePageHtmlShapes = (Object.values(editor.store.allRecords()) as unknown[])
            .filter(isHtmlPageShapeRecord)
            .filter(r => r.parentId === sourceShape?.parentId)
            .sort((a, b) => a.x - b.x)
          const currentIdx = samePageHtmlShapes.findIndex(s => s.id === shape.id)
          const targetIdx = e.data.direction === 'next' ? currentIdx + 1 : currentIdx - 1
          const targetShape = samePageHtmlShapes[targetIdx]
          if (!targetShape) return
          recordPlaceDeparture(editor)
          recordHtmlNavigationStart(editor)
          const sourceLeftScreen = isTemporaryMarkdownNavigation
            ? editor.pageToScreen({ x: sourceShape.x, y: sourceShape.y }).x
            : null
          window.dispatchEvent(new CustomEvent('annotation-viewer-navigation-start', {
            detail: { shapeId: shape.id },
          }))
          setCameraKeepingDocumentMargin(editor, targetShape, targetShape.y, 0.2, sourceLeftScreen)
          recordHtmlNavigationEnd(editor)
          return
        }

        const match = String(shape.id).match(/^(shape:.*-page-)(\d+)$/)
        const targetShape = match
          ? editor.store.get(`${match[1]}${Number(match[2]) + (e.data.direction === 'next' ? 1 : -1)}` as TLShapeId) as HtmlPageShapeRecord | undefined
          : undefined
        if (targetShape?.parentId) {
          recordHtmlNavigationStart(editor)
          const pageChanged = targetShape.parentId !== editor.getCurrentPageId()
          if (pageChanged) editor.setCurrentPage(targetShape.parentId)
          const centerTarget = () => {
            const fresh = editor.store.get(targetShape.id) as HtmlPageShapeRecord | undefined
            if (!fresh) return
            const vpHeight = editor.getViewportPageBounds().h
            editor.centerOnPoint(
              { x: fresh.x + fresh.props.w / 2, y: fresh.y + vpHeight * 0.3 },
              { animation: { duration: 300 } }
            )
            recordHtmlNavigationEnd(editor)
          }
          if (pageChanged) setTimeout(centerTarget, 100)
          else centerTarget()
        }
        return
      }
      if (e.data?.type === 'tlda-doc-health' && e.data.shapeId === shape.id) {
        const report = e.data.report as DocHealthReport
        htmlDocHealth.set(shape.id, report)
        setDocHealth(report)
        return
      }
      if (e.data?.type === 'tlda-headings' && e.data.shapeId === shape.id) {
        htmlHeadingPositions.set(shape.id, e.data.positions)
        if (Array.isArray(e.data.outline)) setHtmlHeadingOutline(shape.id, e.data.outline)
        retryPendingPaneActivation(shape.id)
        return
      }
      if (e.data?.type === 'tlda-scrolly-regions' && e.data.shapeId === shape.id) {
        htmlScrollyRegions.set(shape.id, e.data.regions)
        return
      }
      if (e.data?.type === 'tlda-fragment-state' && e.data.shapeId === shape.id) {
        const indexh = Number(e.data.indexh) || 0
        const indexv = Number(e.data.indexv) || 0
        // A remounted frame of the shape's own is sent back to the reader's
        // place once, on its start-up report (src/deckFramePlace.ts).
        const cause = !('cause' in e.data) ? undefined : typeof e.data.cause === 'string' ? e.data.cause : null
        const back = noteDeckFragmentReport(shape.id, (e.source as Window | null) ?? null, { indexh, indexv, current: Number(e.data.current) || 0 }, ownsPageLayout, cause)
        // Tagged as the app's own, so a slide hover does not take it for the reader stepping.
        if (back) iframeRef.current?.contentWindow?.postMessage({ type: 'tlda-fragment-goto', ...back, requestId: `fragment-restore:${shape.id}` }, '*')
        return
      }
      if (e.data?.type === 'tlda-figures' && e.data.shapeId === shape.id) {
        // Defer figure shape creation so it doesn't block initial render
        requestAnimationFrame(() => {
          const current = editor.store.get(shape.id) as any
          if (!current) return
          // Retire records from an older document before rebuilding: the
          // report's membership key changes exactly when the figure set does,
          // and anything the new report skips (inactive panes are never
          // re-reported) would otherwise paint stale figures indefinitely.
          // The first keyed report after load retires too: room snapshots
          // persist figure records across loads, so a fresh memory map is no
          // evidence the store is clean. A baseline set before hydration is
          // reset by the synced-remote effect, so the retiring report is
          // always post-hydration. Reports without a key (older injected
          // pages) keep the legacy update-only path.
          const incomingKey = typeof e.data.figuresKey === 'string' ? e.data.figuresKey : null
          const lastKey = htmlFigureKeys.get(shape.id)
          if (incomingKey !== null) htmlFigureKeys.set(shape.id, incomingKey)
          if (incomingKey !== null && incomingKey !== lastKey) {
            const stale = staleFigureShapeIds(editor.store.allRecords(), shape.id)
            // Locked shapes: deleteShapes skips them, so remove from the
            // store directly (same reason as RibbonEraserTool).
            if (stale.length > 0) editor.store.remove(stale as TLShapeId[])
          }
          const figures = e.data.figures as Array<{
            svgUrl: string; inline?: boolean; offsetX?: number; offsetY: number; w: number; h: number;
            id: string | null; caption: string | null; index: number;
            group?: string | null;
            pane?: string | null;
          }>
          // Batch: collect all new shapes, create in one call
          const toCreate: any[] = []
          for (const fig of figures) {
            const figShapeId = createShapeId(`fig-${shape.id}-${fig.index}`)
            const existing = editor.store.get(figShapeId)
            if (!existing) {
              toCreate.push({
                id: figShapeId,
                type: 'svg-figure' as any,
                x: current.x + (fig.offsetX || 0),
                y: current.y + fig.offsetY,
                isLocked: true,
                // Locked figures are app-managed, not drawn: pin opacity so
                // creation never inherits the 0.7 drawing default again.
                opacity: 1,
                // Absent optionals stay out: ['put', undefined] goes
                // ["put",null] on the JSON wire and the schema rejects it.
                props: {
                  w: fig.w,
                  h: fig.h,
                  svgUrl: fig.svgUrl,
                  parentShapeId: shape.id,
                  offsetY: fig.offsetY,
                  ...(fig.caption ? { caption: fig.caption } : null),
                  ...(fig.group ? { group: fig.group } : null),
                  ...(fig.pane ? { paneId: fig.pane } : null),
                  ...(fig.inline ? { figureIdx: fig.index } : null),
                },
              })
            } else {
              const existingPane = (existing as any).props.paneId || null
              const incomingPane = fig.pane || null
              const newX = current.x + (fig.offsetX || 0)
              const newY = current.y + fig.offsetY
              // The report defines what figure lives at this index, so the record is
              // kept agreeing with it: identity and content fields are rewritten with
              // position, exactly as creation writes them, and a slot a later report
              // re-uses shows the reported figure rather than a stale one. Absent
              // optional keys are deleted, never written undefined: a patch turns an
              // added undefined into null on the wire and the schema rejects it
              // (creation's full put drops undefined keys; patches do not).
              const p = (existing as any).props || {}
              const identityDiffers =
                (p.svgUrl || '') !== (fig.svgUrl || '') ||
                (p.offsetY || 0) !== fig.offsetY ||
                (p.caption || null) !== (fig.caption || null) ||
                (p.group || null) !== (fig.group || null) ||
                ((p.figureIdx ?? null) !== (fig.inline ? fig.index : null))
              // Locked figures are app-managed: an opacity below 1 on one is the
              // inherited drawing default, never a user edit (locked shapes
              // are unselectable). An explicitly unlocked record keeps its own.
              const opacityDefaulted = (existing as any).isLocked !== false && (existing as any).opacity !== 1
              if (Math.abs((existing as any).x - newX) > 3 ||
                  Math.abs((existing as any).y - newY) > 3 ||
                  Math.abs((existing as any).props.h - fig.h) > 3 ||
                  Math.abs((existing as any).props.w - fig.w) > 3 ||
                  existingPane !== incomingPane ||
                  identityDiffers ||
                  opacityDefaulted) {
                editor.store.update(figShapeId, (s: any) => {
                  const nextProps: any = { ...s.props, w: fig.w, h: fig.h, svgUrl: fig.svgUrl, offsetY: fig.offsetY }
                  if (fig.caption) nextProps.caption = fig.caption
                  else if ('caption' in (s.props || {})) delete nextProps.caption
                  if (fig.group) nextProps.group = fig.group
                  else if ('group' in (s.props || {})) delete nextProps.group
                  if (fig.inline) nextProps.figureIdx = fig.index
                  else if ('figureIdx' in (s.props || {})) delete nextProps.figureIdx
                  if (incomingPane) nextProps.paneId = incomingPane
                  else if ('paneId' in (s.props || {})) delete nextProps.paneId
                  const next: any = { ...s, x: newX, y: newY, props: nextProps }
                  if (s.isLocked !== false && s.opacity !== 1) next.opacity = 1
                  return next
                })
              }
            }
          }
          if (toCreate.length > 0) {
            editor.createShapes(toCreate)
          }
        })
        return
      }
      if (e.data?.type === 'tlda-mermaid-diagrams' && e.data.shapeId === shape.id) {
        const current = editor.store.get(shape.id)
        if (!isHtmlPageShapeRecord(current)) return
        const diagrams = Array.isArray(e.data.diagrams) ? e.data.diagrams : []
        void syncMermaidDiagrams(editor, current, diagrams)
        return
      }
      if (e.data?.type === 'tlda-element-position' && e.data.shapeId === shape.id) {
        // Convert iframe element position to canvas coordinates and scroll camera
        const current = editor.store.get(shape.id) as any
        if (current) {
          const docWidth = e.data.docWidth > 0 ? e.data.docWidth : current.props.w
          const scale = current.props.w / docWidth // iframe viewport, measured per report
          const canvasY = current.y + (e.data.offsetTop * scale)
          const canvasX = current.x + current.props.w / 2
          editor.centerOnPoint({ x: canvasX, y: canvasY }, { animation: { duration: 300 } })
        }
        return
      }
      if (e.data?.type === 'tlda-slide-ready' && e.data.shapeId === shape.id) {
        // A (re)loaded deck starts with native controls visible; re-assert the
        // handshake state so a navigator that is already up hides them again.
        // This is what keeps a rebuild from stranding the deck bare or native.
        if (String(shape.props.url || '').includes('_tldaDeck=1')) {
          // The writing arrangement is navigated by the canvas. Native Reveal
          // arrows describe presentation state, not this vertical scroll view.
          postDeckNavActive(shape.id, deckArrangementOptions(shape.props.url).mode === 'vertical' || isDeckNavActive(shape.id))
        }
        return
      }
      if (e.data?.type === 'tlda-slide-background' && e.data.shapeId === shape.id) {
        if (typeof e.data.color === 'string') {
          window.document.documentElement.style.setProperty('--tlda-slide-background', e.data.color)
        }
        return
      }
      if (e.data?.type === 'tlda-deck-extent' && e.data.shapeId === shape.id) {
        // The initial main frame is visible before load/fonts publish its ref.
        // Reply to its own DOM frame; replacements still use the committed ref.
        const frame = iframeRef.current ?? (!viewportId ? slideIframe(shape.id) : null)
        const target = frame?.contentWindow
        if (!target || e.source !== target) return
        // The deck reports its address space; we answer with where each address
        // goes. Reveal gives existence and address, tlda gives position — this
        // exchange is the whole of the coordinate frame. Content heights ride
        // along once measured so an overflowing slide grows its own box
        // instead of being cropped by it; absent until the bridge settles.
        const layout = deckLayout(withMeasuredHeights(e.data.slides || []), {
          width: e.data.width,
          height: e.data.height,
          ...deckArrangementOptions(shape.props.url || ''),
        })
        target.postMessage(
          { type: 'tlda-deck-layout', layout }, '*',
        )
        // The frames are this same layout, drawn as canvas overlays below —
        // one source of position, read twice, never two answers.
        setDeckFrameRects(layout.rects)
        // The canvas's own frame, not a viewer's copy: keep the slide being
        // looked at where it is on screen while the strip re-lays out.
        if (!viewportId) {
          recordLiveDeckLayout(shape.id, layout)
          holdDeckStill(editor, shape.id, layout.rects, deckArrangementOptions(shape.props.url || '').mode === 'vertical' ? 'y' : 'x')
        }
        // The shape is the whole strip, so the CANVAS pans across the slides
        // rather than the iframe scrolling between them.
        const deckShape = editor.store.get(shape.id)
        if (!isHtmlPageShapeRecord(deckShape)) return
        if (
          Math.abs(layout.stripWidth - deckShape.props.w) > 5 ||
          Math.abs(layout.stripHeight - deckShape.props.h) > 5
        ) {
          let appliedDeckLocally = false
          const applyLocalDeckMeasurement = () => {
            const latest = editor.store.get(shape.id)
            if (!isHtmlPageShapeRecord(latest)) return
            editor.store.mergeRemoteChanges(() => {
              editor.store.update(shape.id, (s) => {
                const record = s as unknown as HtmlPageShapeRecord
                return {
                  ...s,
                  props: { ...record.props, w: layout.stripWidth, h: layout.stripHeight },
                }
              })
            })
            appliedDeckLocally = true
          }
          const wrote = measuredGeometryWriterRef.current.report({
            permissionKnown: isPresentPermissionKnown(),
            mayWrite: canPresent(),
          }, () => {
            const latest = editor.store.get(shape.id)
            if (!isHtmlPageShapeRecord(latest)) return
            editor.store.update(shape.id, (s) => {
              const record = s as unknown as HtmlPageShapeRecord
              return {
                ...s,
                props: { ...record.props, w: layout.stripWidth, h: layout.stripHeight },
              }
            })
          }, applyLocalDeckMeasurement)
          if (!wrote && !appliedDeckLocally && (isClassroomDocumentWorkspace() || PAGES_FROM === 'files')) {
            applyLocalDeckMeasurement()
          }
        }
        return
      }
      if (e.data?.type === 'tlda-resize' && e.data.shapeId === shape.id) {
        const current = editor.store.get(shape.id) as any
        if (!current) return
        retryPendingPaneActivation(shape.id)
        // A deck's size is its strip, set from the layout above. The bridge's
        // own height reports measure ONE slide, so letting them through would
        // fight the strip — and that path only ever climbs (minH = current h).
        if (current.props.url?.includes('_tldaDeck=1')) return
        const isSlideShape = current.props.url?.includes('_tldaH=')
        const minH = isSlideShape ? current.props.h : 200
        const newH = Math.max(minH, 200, Math.round(e.data.height))
        const hasMarkingChrome = Boolean(iframeRef.current?.contentDocument?.querySelector('.tlda-marking-pick'))
        if (hasMarkingChrome && markingDocumentWidthRef.current === null) {
          // The answer is deliberately outside the chapter column. Remember
          // the chapter's width before that overflow is reported so opening a
          // student pane cannot resize the page and reflow every paragraph.
          markingDocumentWidthRef.current = current.props.w
        } else if (!hasMarkingChrome) {
          markingDocumentWidthRef.current = null
        }
        const documentW = isSlideShape ? null : htmlPageDocumentWidth(iframeRef.current)
        const newW = markingDocumentWidthRef.current
          ?? (documentW ? Math.max(current.props.w, documentW) : current.props.w)
        if (Math.abs(newH - current.props.h) > 5 || Math.abs(newW - current.props.w) > 5) {
          const updateCameraBounds = () => {
            if (isSlideShape) {
              const slideShapes = editor.getCurrentPageShapes()
                .filter((s: any) => s.type === 'html-page' && (s.props?.url?.includes('_tldaDeck=1') || s.props?.url?.includes('_tldaH=')))
              const bounds = slideShapes.reduce((acc: Box | null, s: any) => {
                const h = s.id === shape.id ? newH : s.props.h
                const box = new Box(s.x, s.y, s.props.w, h)
                return acc ? acc.union(box) : box
              }, null)
              if (bounds) {
                editor.setCameraOptions({
                  constraints: {
                    bounds,
                    padding: { x: 16, y: 16 },
                    origin: { x: 0, y: 0 },
                    initialZoom: 'default',
                    baseZoom: 'default',
                    behavior: 'free',
                  },
                })
              }
            } else {
              const bounds = htmlPageBoundsOnCurrentPage(editor, shape.id, newW, newH)
              if (bounds) {
                const cam = editor.getCamera()
                editor.setCameraOptions({
                  constraints: {
                    bounds,
                    padding: { x: 100, y: 50 },
                    origin: { x: 0.5, y: 0 },
                    initialZoom: 'fit-x-100',
                    baseZoom: 'default',
                    behavior: 'free',
                  },
                })
                editor.setCamera({ x: cam.x, y: cam.y, z: cam.z })
              }
            }
          }
          // Keep the measurement itself, not the shared-write callback, for a
          // classroom reader whose operator permission resolves denied later.
          // mergeRemoteChanges applies geometry locally without a shared push.
          let appliedLocally = false
          const applyLocalMeasurement = () => {
            const latest = editor.store.get(shape.id)
            if (!isHtmlPageShapeRecord(latest)) return
            editor.store.mergeRemoteChanges(() => {
              editor.store.update(shape.id, (s: any) => ({
                ...s,
                props: { ...s.props, w: newW, h: newH },
              }))
            })
            updateCameraBounds()
            appliedLocally = true
          }
          const wrote = measuredGeometryWriterRef.current.report({
            permissionKnown: isPresentPermissionKnown(),
            mayWrite: canPresent(),
          }, () => {
            const latest = editor.store.get(shape.id)
            if (!isHtmlPageShapeRecord(latest) || (
              Math.abs(newH - latest.props.h) <= 5 &&
              Math.abs(newW - latest.props.w) <= 5
            )) return
            editor.store.update(shape.id, (s: any) => ({
              ...s,
              props: { ...s.props, w: newW, h: newH },
            }))
          }, isClassroomSurface() ? applyLocalMeasurement : undefined)
          // These existing local views never initialize viewer auth, so their
          // unknown permission must not wait for resolution.
          if (!wrote && !appliedLocally && (isClassroomDocumentWorkspace() || PAGES_FROM === 'files')) {
            applyLocalMeasurement()
          }
          if (!appliedLocally) updateCameraBounds()
        }
      }
    }
    // Second-click-commits needs to know whether the reader did anything in the
    // docview since the peek: any pointer press or wheel gesture inside it.
    const noteDocviewTouch = (e: Event) => {
      const el = e.target as unknown as { closest?: (sel: string) => unknown } | null
      if (el && typeof el.closest === 'function' && el.closest('.fleet-docview')) {
        linkPeekTracker.noteTouch()
      }
    }
    window.addEventListener('pointerdown', noteDocviewTouch, true)
    window.addEventListener('wheel', noteDocviewTouch, { capture: true, passive: true })
    window.addEventListener('message', handler)
    return () => {
      if (!viewportId) clearLiveDeckLayout(shape.id)
      window.removeEventListener('message', handler)
      window.removeEventListener('pointerdown', noteDocviewTouch, true)
      window.removeEventListener('wheel', noteDocviewTouch, true)
      if (docLinkHoverTimerRef.current) clearTimeout(docLinkHoverTimerRef.current)
      if (docLinkOutTimerRef.current) clearTimeout(docLinkOutTimerRef.current)
      pageLinkHoverSeqRef.current += 1
      if (pageLinkHoverTimerRef.current) clearTimeout(pageLinkHoverTimerRef.current)
      if (pageLinkOutTimerRef.current) clearTimeout(pageLinkOutTimerRef.current)
    }
  }, [shape.id, editor, ownsPageLayout])

  // A published copy renders shapes synced from every other copy: a url
  // authored under the live root 404s on a project-pages subpath, where the
  // same bytes answer under this copy's base. Re-root render-locally — the
  // room keeps whatever each author wrote, and each reader reads its own.
  const storedShapeUrl = shape.props.url ?? ''
  const shapeSrcUrl = exporting
    ? storedShapeUrl
    : PAGES_FROM === 'files'
      ? resolveShapeUrlForServeBase(storedShapeUrl, FILES_BASE, window.location.origin)
      : resolveShapeUrlForCurrentPage(
          storedShapeUrl,
          project?.pages.find(page => page.shapeId === shape.id)?.src,
          window.location.origin,
        )
  // Pass shape ID and auth token to iframe
  const urlWithParams = shapeSrcUrl
    ? appendToken(shapeSrcUrl + (shapeSrcUrl.includes('?') ? '&' : '?') + `_tldaShape=${shape.id}`)
    : ''
  const iframeTitle = htmlPageIframeTitle(shape)

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    let detach: (() => void) | undefined
    const attach = () => {
      detach?.()
      detach = undefined
      // Same-origin rendered pages expose their surface directly. Cross-origin
      // pages retain their native controls and do not expose a DOM to us.
      const doc = iframe.contentDocument
      if (doc) {
        const pencil = attachBrowsePencilGestures(editor, doc, iframe)
        const pageSource =
          shape.props.source ||
          (project?.pages as Array<{ shapeId: string; source?: string }> | undefined)?.find(p => p.shapeId === shape.id)?.source ||
          (project?.slideInfo as { slides?: Array<{ file?: string }> } | undefined)?.slides?.find(s => s?.file)?.file ||
          ''
        const source = project?.projectName
          ? attachHtmlSourceClick(doc, project.projectName, pageSource, window.document)
          : () => {}
        const leanSource = project?.projectName && PAPER_LEAN_URL_RE.test(shape.props.url || '')
          ? attachPaperLeanSourceClick(doc, project.projectName, openSource, async (target, _page, label, fromLabel) => {
              const prevCam = editor.getCamera()
              const moved = await jumpToPaperLeanEntry(editor, {
                target,
                label,
                onError: message => showNavigateToast(editor, shape.id, message),
              })
              if (moved && project?.projectName) {
                setPaperLeanReturn(project.projectName, {
                  label: fromLabel || 'previous result',
                  camera: { x: prevCam.x, y: prevCam.y, z: prevCam.z },
                })
              }
            })
          : () => {}
        detach = () => { pencil(); source(); leanSource() }
      }
    }
    iframe.addEventListener('load', attach)
    attach()
    return () => { iframe.removeEventListener('load', attach); detach?.() }
  }, [editor, isNearViewport, routedElsewhere, urlWithParams, loadFailed, frameEpoch, project?.projectName, shape.props.source, shape.id])

  // Re-request a placeholder's document. A failure can be transient — a reload
  // that landed mid-publish — so the placeholder offers the retry rather than
  // waiting for the next rebuild. The new token makes the frame re-fetch rather
  // than replay the error document it holds, and the URL change clears the
  // placeholder, since the failure is derived against the current URL.
  const retryFailedLoad = useCallback(() => {
    if (!previewUrl) return
    setRetried({ sourceUrl: previewUrl, url: htmlPageReloadUrl(previewUrl, Date.now()) })
  }, [previewUrl])

  const failedLoadName = (() => {
    const source = String(shape.props.source || '').trim()
    if (source) return source
    try {
      const path = new URL(failedForUrl || shape.props.url || '', window.location.origin).pathname
      const file = path.split('/').filter(Boolean).pop()
      if (file) return decodeURIComponent(file)
    } catch { /* fall through to the raw URL */ }
    return failedForUrl || shape.props.url || 'this document'
  })()

  return (
    <HTMLContainer>
      <div className="document-download-host" style={{
        width: shape.props.w,
        height: shape.props.h,
        position: 'relative',
        pointerEvents: iframeActive ? 'auto' : 'none',
      }}
      // The content layer below is `pointer-events: none` while inert, so the
      // tap has to be caught out here, where events still land. Nothing is
      // stopped or consumed — tldraw's listeners are ancestors and still see
      // everything, which is what keeps the pinch working.
      {...(isPageInert && iframeActive
        ? { onPointerDown: onInertPointerDown, onPointerUp: onInertPointerUp }
        : {})}
      >
        {(shape.meta?.markdownPartState === 'filing' || shape.meta?.markdownPartState === 'unconfirmed') && (
          <span role="status" className="markdown-part-status">
            {shape.meta.markdownPartState === 'filing' ? 'Preview · Adding to project…' : 'Preview · Filing unconfirmed'}
          </span>
        )}
        <DocumentDownloadButton
          url={urlWithParams || shape.props.url}
          source={shape.meta?.materializedDoc ? '' : shape.props.source}
          markdownColumn={shape.meta}
          visibleFrame={() => iframeRef.current}
          project={project?.projectName}
        />
        {/* =====================================================================
            DO NOT CHANGE — SLIDE UNCLIPPING INVARIANT (Skip, 2026-11-05):
            "slide rects shouldn't clip / like if content overflows fking let it.
             if there's a faint line through it who gives a fuck / just make shit
             less brittle plz like designing around correct measurement or wahtever
             like not cool"
            "re unclipping: like this fucking like it was done and then it wasn't.
             so a comment is warranted imo / saying like don't change"

            A browser <iframe> clips its painted contents at the <iframe>'s own
            DOM width/height regardless of `overflow: visible` inside or outside
            it. If the deck <iframe> is sized to `100%` of `shape.props.h`
            (1000px authored height), any slide content extending past 1000px
            before or without `measuredHeight` growth is hard-clipped by the
            bottom edge of the <iframe> right at the faint slide frame line.
            Giving deck iframes 4000px of transparent bottom/right bleed ensures
            slides NEVER clip at the slide rect boundary, while `deckFrameRects`
            below still draw the faint 1px slide frames at exact authored rects.
            ===================================================================== */}
        <div style={{
          width: '100%',
          height: '100%',
          overflow: 'visible',
          pointerEvents: iframePointerActive ? 'auto' : 'none',
          // Positioning context for the deck frame overlays below. No visual
          // change on its own: no offsets, no stacking change.
          position: 'relative',
        }}>
          {isNearViewport && !routedElsewhere && urlWithParams && !loadFailed ? (
            <div style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: isDeckShape ? shape.props.w + 4000 : '100%',
              height: isDeckShape ? shape.props.h + 4000 : '100%',
              overflow: 'visible',
            }}>
            <HtmlPageFrame
              frameRef={iframeRef}
              title={iframeTitle}
              url={urlWithParams}
              active={iframePointerActive}
              isFailed={isFailedDocumentLoad}
              // Only a reload of the document on screen is brought to where
              // it is, read from the visible frame itself.
              address={nextUrl => deckReloadAddress(shape.id, iframeRef.current, nextUrl)}
              onCommit={swapped => {
                const frame = iframeRef.current
                if (!frame) return
                handleIframeLoad(swapped)
                setFrameEpoch(epoch => epoch + 1)
              }}
              onError={(url, error) => {
                noteHtmlIframeUpdateFailed(shape.id, url)
                showNavigateToast(editor, shape.id, `Could not update this page. The previous version is still visible.\n${error}`)
              }}
              onDispose={(frame) => {
                if (!iframeRef.current || iframeRef.current === frame) {
                  layoutReadyCleanupRef.current?.()
                  layoutReadyCleanupRef.current = null
                }
                if (htmlIframeElements.get(shape.id) === frame) htmlIframeElements.delete(shape.id)
                detachRglSyncRef.current?.()
                detachRglSyncRef.current = null
                detachCanvasMarksRef.current?.()
                detachCanvasMarksRef.current = null
              }}
            />
            </div>
          ) : loadFailed ? (
            <div style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              pointerEvents: 'auto',
            }}>
              <div style={{
                maxWidth: '80%',
                padding: '16px 20px',
                borderRadius: '8px',
                background: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)',
                boxShadow: 'inset 0 0 0 1px color-mix(in srgb, currentColor 14%, transparent)',
                color: isDark ? 'rgba(255,255,255,0.75)' : 'rgba(0,0,0,0.65)',
                fontSize: '13px',
                lineHeight: '1.5',
                fontFamily: '-apple-system, sans-serif',
                textAlign: 'center',
              }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>{failedLoadName}</div>
                <div>Not built — the server has no copy at this address.</div>
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); retryFailedLoad() }}
                  style={{
                    marginTop: 10,
                    padding: '4px 14px',
                    borderRadius: 6,
                    border: '1px solid color-mix(in srgb, currentColor 25%, transparent)',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: 12,
                    cursor: 'pointer',
                  }}
                >
                  Retry
                </button>
              </div>
            </div>
          ) : (
            <div style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: isDark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.15)',
              fontSize: '14px',
              fontFamily: '-apple-system, sans-serif',
            }}>
              {urlWithParams ? 'Loading...' : ''}
            </div>
          )}
          {/* Deck slide frames. Outset from each slide rect so the hairline
              sits in whitespace, never on content — and painted out here
              because the iframe viewport clips anything outside it. Border-box
              keeps the stroke exactly on the outset; pointer-events none so
              browse and text selection pass through to the slide. Gated on a
              deck URL as well as the extent state, so stale rects never paint
              on a shape whose URL stopped being a deck. */}
          {isNearViewport && urlWithParams && isDeckShape && deckFrameRects?.map(rect => (
            <div
              key={rect.index}
              aria-hidden
              style={{
                position: 'absolute',
                left: rect.x - DECK_FRAME_OUTSET,
                top: rect.y - DECK_FRAME_OUTSET,
                width: rect.width + DECK_FRAME_OUTSET * 2,
                height: rect.height + DECK_FRAME_OUTSET * 2,
                boxSizing: 'border-box',
                border: '1px solid rgba(15, 23, 42, 0.14)',
                pointerEvents: 'none',
              }}
            />
          ))}
          {/* The reviewer's lint flag on the active slide, outside its frame's
              top-right rim (docs/deck-lint-flags.md §3). Authoring only: never
              the classroom, a ?preview=1 view, an export, or a file-served copy. */}
          {isNearViewport && urlWithParams && isDeckShape && !!deckFrameRects?.length && project?.projectName
            && PAGES_FROM !== 'files'
            && lintFlagsSurfaceAllowed({
              search: window.location.search,
              classroom: isClassroomSurface() || isClassroomDocumentWorkspace(),
              exporting: !!exporting,
            })
            ? <DeckLintFlagPills shapeId={shape.id} project={project.projectName} rects={deckFrameRects} />
            : null}
        </div>
        {/* Shown only when something is broken or unmeasurable — a badge on every
            healthy chapter is a badge nobody reads. The title carries the
            renderer's own message, which names the macro at fault. */}
        {docHealth && (docHealth.broken?.length > 0 || (docHealth.unknown?.length ?? 0) > 0) && (
          <div
            title={[...(docHealth.broken ?? []), ...(docHealth.unknown ?? [])]
              .map((k) => {
                const probe = docHealth[k as 'math' | 'webr' | 'reveal' | 'images']
                return `${k}: ${probe?.why || 'broken'}${probe?.detail ? ` — ${probe.detail}` : ''}${probe?.error ? ` — ${probe.error}` : ''}`
              })
              .join('\n')}
            style={{
              position: 'absolute',
              top: 8,
              right: 8,
              zIndex: 3,
              pointerEvents: 'auto',
              padding: '3px 8px',
              borderRadius: 4,
              background: isDark ? 'rgba(120,20,20,0.85)' : 'rgba(204,0,0,0.9)',
              color: '#fff',
              fontFamily: '-apple-system, sans-serif',
              fontSize: 11,
              fontWeight: 500,
              letterSpacing: '0.01em',
              cursor: 'default',
            }}
            onPointerDown={stopEventPropagation}
          >
            {docHealth.broken?.length
              ? `${docHealth.broken.join(', ')} did not render`
              : `could not check ${(docHealth.unknown ?? []).join(', ')}`}
          </div>
        )}
        {/* Slides: full-size overlay captures wheel events in parent context,
            avoiding the Safari postMessage round-trip for scroll gestures */}
        {isSlide && !iframeActive && (
          <div style={{
            position: 'absolute',
            inset: 0,
            pointerEvents: 'auto',
            zIndex: 1,
          }} />
        )}
      </div>
    </HTMLContainer>
  )
}
