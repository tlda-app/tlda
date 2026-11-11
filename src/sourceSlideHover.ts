/**
 * Showing one slide of a deck in the annotation viewer: the live view of a
 * canvas region that chat's reference hovers already open. Nothing here
 * renders a slide; it finds the slide's box on the canvas and asks the viewer
 * to show it.
 */
import { getDeviceId, getHumanId, isDeviceReady } from './fleet/fleet-data.mjs'
import { htmlIframeElements } from './htmlIframeRegistry'
import { htmlDocumentHasSourceFile, htmlMarkedElementNear, htmlSlideCanvasBox, type HtmlSlideBox } from './htmlSourceAnchors'
import { isDeckWritingShape } from './loaders/deckWriting'
import { normalizeSourceFile } from './sourceLocation'
import { cameraIsAppMade, cameraKeyOf } from './appCameraMoves'
import { dispatchManagedAnnotationViewerHide, dispatchManagedAnnotationViewerRequest } from './wm/annotation-viewer-surface'

type DeckShape = { id: string; type?: string; props?: { source?: string; url?: string; h?: number } }
type CanvasEditor = {
  getCurrentPageShapes?: () => DeckShape[]
  getShapePageBounds?: (id: string) => unknown
}

export type FoundSlide = { box: HtmlSlideBox; step: number | null }

function mainEditor(): CanvasEditor | null {
  return (typeof window !== 'undefined' && (window as Window & { __tldraw_editor__?: CanvasEditor }).__tldraw_editor__) || null
}

// The Writing arrangement first: it is the one beside the editor.
function deckShapes(editor: CanvasEditor): DeckShape[] {
  return (editor.getCurrentPageShapes?.() || [])
    .filter(shape => shape.type === 'html-page' && shape.props?.url?.includes('_tldaDeck=1'))
    .sort((a, b) => Number(isDeckWritingShape(b)) - Number(isDeckWritingShape(a)))
}

function fragmentStep(el: Element | null): number | null {
  const fragment = el?.closest('.fragment')
  const index = fragment?.getAttribute('data-fragment-index')
  return index == null ? null : Number(index) + 1
}

/** The slide a source line lands on, and its fragment step if the line is inside a fragment. */
export function slideForSourceLine(file: string, line: number): FoundSlide | null {
  const editor = mainEditor()
  if (!editor) return null
  const wanted = normalizeSourceFile(file)
  for (const shape of deckShapes(editor)) {
    const doc = htmlIframeElements.get(shape.id)?.contentDocument
    if (!doc) continue
    if (normalizeSourceFile(shape.props?.source || '') !== wanted && !htmlDocumentHasSourceFile(doc, wanted)) continue
    let marked: Element | null = null
    const box = htmlSlideCanvasBox(shape, editor.getShapePageBounds?.(shape.id), (d, pageFile) => {
      marked = htmlMarkedElementNear(d, pageFile, wanted, line)
      return marked
    })
    if (box) return { box, step: fragmentStep(marked) }
  }
  return null
}

/** A slide named by id in a deck page (`/docs/<project>/<file>.html`). */
export function slideForId(docPath: string, slideId: string): FoundSlide | null {
  const editor = mainEditor()
  if (!editor) return null
  for (const shape of deckShapes(editor)) {
    let path = ''
    try { path = new URL(shape.props?.url || '', 'https://tlda.invalid').pathname } catch { continue }
    if (path !== docPath) continue
    const box = htmlSlideCanvasBox(shape, editor.getShapePageBounds?.(shape.id), d => d.getElementById(slideId))
    if (box) return { box, step: null }
  }
  return null
}

type ClientRect = { left: number; top: number; right: number; bottom: number; width: number; height: number }

// A hover that stepped the deck to a fragment, and what to put back when the
// hover ends: the slide the deck was on and its fragment count there. Every
// command the hover sends is tagged, and the deck's bridge reports every
// change under the tag of the command that caused it, including the fragment
// events Reveal fires while carrying it out. Any other report is a change the
// hover did not make: the reader's, and then their navigation stands.
//
// A build while the hover is open replaces the deck's frame. The new frame
// loading, and the app replaying its fragments into it, are not the reader:
// until the new frame's load report arrives, nothing it reports cancels the
// return, and the place the deck was before the hover is kept by its slide
// address, to go back to on close if that slide is still in the deck.
type SteppedDeck = {
  shapeId: string
  before: { indexh: number; indexv: number; current: number } | null
  // The frame whose reports are the reader's once it has loaded.
  frame: unknown
  cancelled: boolean
  detach: () => void
}
let stepped: SteppedDeck | null = null
let returnWatch: number | null = null
let requestSeq = 0
const HOVER_REQUEST = 'slide-hover:'
// Causes the bridge and the deck shape give to changes no reader made: a frame
// loading (server/lib/html-injector.mjs) and the app replaying the fragments a
// reloaded frame had (src/shapes/HtmlPageShape.tsx).
const FRAME_LOAD = 'tlda-frame-load'
const FRAGMENT_RESTORE = 'fragment-restore:'

// Per deck frame, the state the hover's own commands last put it in, as the
// bridge reported it (slide and fragment count), and whether anything else
// has reported since the hover's latest command. A report from someone else
// voids the state: a hover reply still in flight then describes a deck the
// reader has also moved, and is not the hover's. Only replies to the latest
// command count; an earlier one's delayed reply may predate it.
type HoverState = { since: number; state: string | null; foreignSince: boolean }
const hoverStates = new Map<string, HoverState>()

type RevealLike = {
  getCurrentSlide?: () => Element | null
  getIndices?: (slide?: Element) => { h: number; v?: number }
}

function deckReveal(shapeId: string) {
  return (deckFrame(shapeId)?.contentWindow as (Window & { Reveal?: RevealLike }) | null)?.Reveal || null
}

function deckFrame(shapeId: string) {
  return htmlIframeElements.get(shapeId) || null
}

/** The frame's shown fragments, as the editor's following reads them. */
export function deckFragmentsKey(shapeId: string): string {
  return Array.from(deckFrame(shapeId)?.contentDocument?.querySelectorAll('.fragment.visible') || [])
    .map(el => `${el.closest('section')?.id}:${el.getAttribute('data-fragment-index')}`)
    .join('|')
}

const stateKey = (at: { indexh: number; indexv: number; current: number }) => `${at.indexh}.${at.indexv}:${at.current}`

/**
 * Whether the frame's slide and fragments are the state a slide hover put it
 * in, with nothing else having changed them since.
 */
export function deckFragmentsAreHovers(shapeId: string): boolean {
  const known = hoverStates.get(shapeId)
  const now = deckState(shapeId)
  return !!known?.state && !known.foreignSince && !!now && known.state === stateKey(now)
}

/**
 * The deck's current slide, by its own address, and how many of its fragment
 * steps are showing: read as the bridge reports them. The strip's position
 * (argumentless getIndices) is not the slide's address: in the strip it is the
 * page index, which differs from h/v wherever a deck has vertical slides.
 */
function deckState(shapeId: string): { indexh: number; indexv: number; current: number } | null {
  const reveal = deckReveal(shapeId)
  const slide = reveal?.getCurrentSlide?.()
  const indices = slide ? reveal?.getIndices?.(slide) : null
  if (!slide || !indices) return null
  const shown = new Set<string>()
  slide.querySelectorAll('.fragment').forEach((el, i) => {
    if (el.classList.contains('visible')) shown.add(el.getAttribute('data-fragment-index') ?? `auto-${i}`)
  })
  return { indexh: indices.h, indexv: indices.v || 0, current: shown.size }
}

/** Whether the deck has a slide at this address. */
function deckHasSlide(shapeId: string, at: { indexh: number; indexv: number }): boolean {
  const reveal = deckReveal(shapeId)
  const doc = deckFrame(shapeId)?.contentDocument
  if (!reveal?.getIndices || !doc) return false
  return Array.from(doc.querySelectorAll('section')).some(section => {
    const indices = reveal.getIndices!(section)
    return indices?.h === at.indexh && (indices.v || 0) === at.indexv
  })
}

function goTo(shapeId: string, at: { indexh: number; indexv: number; current: number }) {
  const frame = deckFrame(shapeId)?.contentWindow
  const slide = ++requestSeq
  const fragment = ++requestSeq
  const known = hoverStates.get(shapeId)
  hoverStates.set(shapeId, { since: slide, state: known?.foreignSince ? null : known?.state ?? null, foreignSince: false })
  frame?.postMessage({ type: 'tlda-slide-goto', indexh: at.indexh, indexv: at.indexv, requestId: `${HOVER_REQUEST}${slide}` }, '*')
  frame?.postMessage({ type: 'tlda-fragment-goto', indexh: at.indexh, indexv: at.indexv, current: at.current, requestId: `${HOVER_REQUEST}${fragment}` }, '*')
}

// The deck reports each change naming the command that caused it
// (server/lib/html-injector.mjs, underCommand). The hover's own reports record the state they carry; any other
// report from the frame is a change the hover did not make.
function onDeckReport(event: MessageEvent) {
  const data = event.data
  if (data?.type !== 'tlda-fragment-state' || typeof data.shapeId !== 'string') return
  if (event.source !== deckFrame(data.shapeId)?.contentWindow) return
  const known = hoverStates.get(data.shapeId)
  // `cause` names the command whose carrying out sent the report, including
  // Reveal's own events while it ran; `requestId` only the command answered.
  const cause = typeof data.cause === 'string' ? data.cause : typeof data.requestId === 'string' ? data.requestId : null
  const open = stepped && stepped.shapeId === data.shapeId ? stepped : null
  // A frame loading, or the app replaying its fragments: no reader did this.
  if (cause === FRAME_LOAD || cause?.startsWith(FRAGMENT_RESTORE)) {
    if (open && cause === FRAME_LOAD) open.frame = event.source
    return
  }
  // A rebuilt frame before its load report: its reports are its loading.
  if (open && event.source !== open.frame && !cause?.startsWith(HOVER_REQUEST)) return
  if (cause?.startsWith(HOVER_REQUEST)) {
    const seq = Number(cause.slice(HOVER_REQUEST.length))
    if (known && !known.foreignSince && seq >= known.since && typeof data.indexh === 'number' && typeof data.current === 'number') {
      known.state = stateKey({ indexh: data.indexh, indexv: data.indexv || 0, current: data.current })
    }
    return
  }
  if (known) { known.foreignSince = true; known.state = null }
  if (open) open.cancelled = true
}
let listening = false
function listenForDeckReports() {
  if (listening || typeof window === 'undefined') return
  listening = true
  window.addEventListener('message', onDeckReport)
}

type ListeningEditor = {
  getCamera: () => { x: number; y: number; z: number }
  store: { listen: (fn: () => void, filter: { scope: 'session'; source: 'all' }) => () => void }
}

// A camera move during the hover that the app did not make is the reader's.
function watchReaderCamera(onReaderMove: () => void): () => void {
  const editor = (window as Window & { __tldraw_editor__?: ListeningEditor }).__tldraw_editor__
  if (!editor) return () => {}
  let last = cameraKeyOf(editor.getCamera())
  return editor.store.listen(() => {
    const camera = editor.getCamera()
    const key = cameraKeyOf(camera)
    if (key === last) return
    last = key
    if (!cameraIsAppMade(editor, camera)) onReaderMove()
  }, { scope: 'session', source: 'all' })
}

/** Put the deck back where the hover found it, unless the reader moved it meanwhile. */
function returnStep() {
  if (returnWatch !== null) window.clearInterval(returnWatch)
  returnWatch = null
  const done = stepped
  stepped = null
  if (!done) return
  done.detach()
  if (done.cancelled || !done.before) return
  // A build meanwhile may have removed the slide; then there is nowhere to go back to.
  if (!deckHasSlide(done.shapeId, done.before)) return
  goTo(done.shapeId, done.before)
}

async function hoverSteps(): Promise<boolean> {
  const { getPref } = await import('./preferences')
  return getPref('source-hover-fragment-step') !== false
}

/**
 * Show the slide in the annotation viewer, beside `near` (the hovered text).
 * At a fragment step, and with stepping on (Editor settings), the deck frame
 * is stepped there first so the live view shows that step, and stepped back
 * when the viewer closes.
 */
export async function showSlide(found: FoundSlide, near: ClientRect, source: string) {
  const { box } = found
  // The viewer opens for a known reader on this device. Without one nothing
  // opens, and so nothing is stepped that nothing would put back.
  const owner = isDeviceReady() ? { userId: getHumanId() || '', deviceId: getDeviceId() || '' } : null
  if (!owner?.userId || !owner.deviceId) return
  const step = found.step !== null && await hoverSteps() ? found.step : null
  if (step !== null) {
    stepDeckToFragment(box, step)
    // The viewer can close itself (the pointer leaving it), which tells
    // nobody; the return follows the viewer, not the event that hid it.
    if (returnWatch === null) {
      let seen = false
      returnWatch = window.setInterval(() => {
        const open = !!document.querySelector('.annotation-viewer')
        if (open) seen = true
        else if (seen) returnStep()
      }, 250)
    }
  }
  const label = box.title || box.id || `slide ${box.indexh + 1}`
  dispatchManagedAnnotationViewerRequest({
    surfaceKey: `${source}:slide:${box.shapeId}:${box.indexh}:${box.indexv}:${step ?? 'slide'}`,
    bounds: { x: box.x, y: box.y, w: box.w, h: box.h },
    shapeIds: [],
    label: step !== null ? `${label} · step ${step}` : label,
    chipRect: near,
    // The box is the slide's own; without this the viewer shows a fixed
    // 800-wide strip from x 0, which suits a PDF page and misses a deck.
    useFullBounds: true,
    owner,
    source,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  })
}

/**
 * Step the deck to a hovered fragment, remembering where it was so the hover's
 * end can put it back. A second fragment line while the first is still open
 * keeps the state from before the first: that is what the reader had.
 */
export function stepDeckToFragment(box: { shapeId: string; indexh: number; indexv: number }, step: number) {
  listenForDeckReports()
  if (!stepped || stepped.shapeId !== box.shapeId) {
    if (stepped) returnStep()
    const opened: SteppedDeck = {
      shapeId: box.shapeId, before: deckState(box.shapeId), frame: deckFrame(box.shapeId)?.contentWindow ?? null, cancelled: false, detach: () => {},
    }
    opened.detach = watchReaderCamera(() => { opened.cancelled = true })
    stepped = opened
  }
  goTo(box.shapeId, { indexh: box.indexh, indexv: box.indexv, current: step })
}

export function hideSlide() {
  dispatchManagedAnnotationViewerHide()
  returnStep()
}

/**
 * Hide on leaving the hovered text, unless the pointer went into the viewer:
 * the viewer opens over that text and closes itself when the pointer leaves
 * it. Hiding on the way in removed it at once (chat's hovers make the same
 * exception).
 */
export function hideSlideUnlessIntoViewer(event: MouseEvent) {
  const into = event.relatedTarget
  if (into instanceof Element && into.closest('.annotation-viewer')) return
  hideSlide()
}

/** The deck pages on the canvas, as `/docs/<project>/<file>.html` routes. */
export function deckPageRoutes(): string[] {
  const editor = mainEditor()
  if (!editor) return []
  const routes = new Set<string>()
  for (const shape of deckShapes(editor)) {
    try { routes.add(new URL(shape.props?.url || '', 'https://tlda.invalid').pathname) } catch { /* not a route */ }
  }
  return [...routes]
}

/** The slides of the deck page at `docPath`: id and title, in order. */
export function deckSlides(docPath: string): Array<{ id: string; title: string }> {
  const editor = mainEditor()
  if (!editor) return []
  for (const shape of deckShapes(editor)) {
    let path = ''
    try { path = new URL(shape.props?.url || '', 'https://tlda.invalid').pathname } catch { continue }
    if (path !== docPath) continue
    const doc = htmlIframeElements.get(shape.id)?.contentDocument
    if (!doc) continue
    return Array.from(doc.querySelectorAll<HTMLElement>('.scroll-page > section[id], .scroll-page section[data-index-h][id]'))
      .map(section => ({ id: section.id, title: (section.querySelector('h1,h2')?.textContent || '').trim() }))
      .filter((slide, i, all) => slide.id && all.findIndex(other => other.id === slide.id) === i)
  }
  return []
}
