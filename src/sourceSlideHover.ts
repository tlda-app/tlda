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
// hover ends: the slide the deck was on and its fragment count there.
//
// The step is one command (tlda-hover-step, server/lib/html-injector.mjs)
// that answers with the place it actually reached: a slide with fewer
// fragments than asked for stops at its last. That reached place is what the
// hover then expects everywhere. A bridge without the command never answers
// and never steps, and the hover has nothing to put back.
//
// Whether to put it back is decided inside the frame, not here: the return is
// one conditional command (tlda-hover-return) that names the step, and the
// bridge goes back only if its own document carried that step out and is
// still exactly at the place it reached; it answers with what it did. A
// document that replaced the stepped one in the same frame never carried the
// step out, so a return reaching it does nothing. Reports reaching this page
// are late and not all the reader's, so none of them cancels a return. A
// reader who moves the canvas camera does: a pan does not change the deck's
// slide or step, so the command could not see it. The one case decided
// wrongly is a reader who moves the deck and ends on exactly the hover's step
// before the return is carried out: the deck then goes back.
//
// A step never crosses a build, a new document or a change of frame. The
// hover steps one concrete frame, the shape's registered one
// (htmlIframeElements) when it starts; every command, return and attribution
// stays with that frame. If another frame becomes the registered one (a
// document view's copy taking over the layout), the hover on the old one is
// dropped without a return, and a hover on the new one starts afresh. When
// the controller of the stepped frame starts preparing a replacement
// (deckRebuildStarting), the hover posts its return, in order behind its own
// earlier commands, and lets go, with the viewer left open; the controller
// waits for the return's answer (deckFrameSettled, at most 2 s) before it
// reads the frame's place, and every read it makes goes through
// deckPlaceForSwap: while the return is unanswered, a frame read at exactly
// the place the hover's step reached is taken to be at the place before the
// hover. No step is
// taken while that frame's replacement is being prepared. Every commit of a frame (deckFrameCommitted),
// a replacement or a new document loaded in the same frame, drops whatever
// the hover still holds for it.
type Place = { indexh: number; indexv: number; current: number }
// A step command sent, the document it was sent into, and the place it
// reached once its answer has come from that document.
type Step = { requestId: string; doc: Document; reached: Place | null }
type SteppedDeck = {
  shapeId: string
  frame: HTMLIFrameElement | null
  before: Place | null
  // The hover's latest step.
  step: Step | null
  cancelled: boolean
  detach: () => void
}
// A return sent to a frame and not yet answered, with the step it names and
// the place before the hover; kept until the answer, or with its frame.
type PendingReturn = { requestId: string; step: Step; before: Place; waiters: Array<() => void> }
const pendingReturns = new WeakMap<HTMLIFrameElement, PendingReturn>()
let stepped: SteppedDeck | null = null
let returnWatch: number | null = null
let requestSeq = 0
const HOVER_REQUEST = 'slide-hover:'
// Causes the bridge and the deck shape give to changes no reader made: a frame
// loading (server/lib/html-injector.mjs) and the app replaying the fragments a
// reloaded frame had (src/shapes/HtmlPageShape.tsx).
const FRAME_LOAD = 'tlda-frame-load'
const FRAGMENT_RESTORE = 'fragment-restore:'
// Frames whose replacement is being prepared.
const rebuilding = new WeakSet<HTMLIFrameElement>()
const preparingFor = (shapeId: string) => {
  const frame = deckFrame(shapeId)
  return !!frame && rebuilding.has(frame)
}

// Per deck frame, the state the hover's own commands last put it in, as the
// bridge reported it (slide and fragment count), and whether anything else
// has reported since the hover's latest command. A report of another place
// voids the state: a hover reply still in flight then describes a deck the
// reader has also moved, and is not the hover's. A report of exactly that
// state, with no command named (a navigator re-asserting its address), is
// not a move at all, and leaves it. Only replies to the latest command count;
// an earlier one's delayed reply may predate it. This is what the editor's
// following reads; it does not decide any return.
type HoverState = { since: number; state: string | null; foreignSince: boolean }
const hoverStates = new WeakMap<HTMLIFrameElement, HoverState>()

type RevealLike = {
  getCurrentSlide?: () => Element | null
  getIndices?: (slide?: Element) => { h: number; v?: number }
}

function frameReveal(frame: HTMLIFrameElement | null) {
  return (frame?.contentWindow as (Window & { Reveal?: RevealLike }) | null)?.Reveal || null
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
  const frame = deckFrame(shapeId)
  const known = frame ? hoverStates.get(frame) : undefined
  const now = frameState(frame)
  return !!known?.state && !known.foreignSince && !!now && known.state === stateKey(now)
}

/**
 * The deck's current slide, by its own address, and how many of its fragment
 * steps are showing: read as the bridge reports them. The strip's position
 * (argumentless getIndices) is not the slide's address: in the strip it is the
 * page index, which differs from h/v wherever a deck has vertical slides.
 */
function frameState(frame: HTMLIFrameElement | null): { indexh: number; indexv: number; current: number } | null {
  const reveal = frameReveal(frame)
  const slide = reveal?.getCurrentSlide?.()
  const indices = slide ? reveal?.getIndices?.(slide) : null
  if (!slide || !indices) return null
  const shown = new Set<string>()
  slide.querySelectorAll('.fragment').forEach((el, i) => {
    if (el.classList.contains('visible')) shown.add(el.getAttribute('data-fragment-index') ?? `auto-${i}`)
  })
  return { indexh: indices.h, indexv: indices.v || 0, current: shown.size }
}

// Every hover command is posted to the frame it is for, in order, like every
// other command to a deck.
function goTo(frame: HTMLIFrameElement, doc: Document, at: { indexh: number; indexv: number; current: number }): Step {
  const seq = ++requestSeq
  const known = hoverStates.get(frame)
  hoverStates.set(frame, { since: seq, state: known?.foreignSince ? null : known?.state ?? null, foreignSince: false })
  const requestId = `${HOVER_REQUEST}${seq}`
  frame.contentWindow?.postMessage({ type: 'tlda-hover-step', indexh: at.indexh, indexv: at.indexv, current: at.current, requestId }, '*')
  return { requestId, doc, reached: null }
}

// The frame's loaded document, when this page can see it (same origin).
function frameDocument(frame: HTMLIFrameElement): Document | null {
  try { return frame.contentDocument } catch { return null }
}

// An answer counts only from the frame the command went to, while it still
// holds the document the command was sent into.
const fromStepDocument = (event: MessageEvent, frame: HTMLIFrameElement, step: Step) =>
  event.source === frame.contentWindow && frameDocument(frame) === step.doc

const samePlace = (a: Place, b: Place) => a.indexh === b.indexh && a.indexv === b.indexv && a.current === b.current

// The hover on a frame that is no longer the shape's registered one is over,
// with no return: its frame is not the one the reader is looking at now.
function dropIfFrameMoved() {
  if (!stepped || deckFrame(stepped.shapeId) === stepped.frame) return
  if (returnWatch !== null) window.clearInterval(returnWatch)
  returnWatch = null
  stepped.detach()
  stepped = null
}

// The deck reports each change naming the command that caused it
// (server/lib/html-injector.mjs, underCommand). The hover's own reports record the state they carry; any other
// report from the frame is a change the hover did not make.
function onDeckReport(event: MessageEvent) {
  const data = event.data
  if (typeof data?.shapeId !== 'string') return
  // A step's answer: the place it reached, from the document it was sent into.
  if (data.type === 'tlda-hover-step-result') {
    const frame = stepped?.frame
    const step = stepped?.step
    if (!frame || !step || data.requestId !== step.requestId || !fromStepDocument(event, frame, step)) return
    const reached = data.reached
    if (typeof reached?.indexh !== 'number' || typeof reached.current !== 'number') return
    step.reached = { indexh: reached.indexh, indexv: reached.indexv || 0, current: reached.current }
    const known = hoverStates.get(frame)
    if (known && !known.foreignSince && Number(step.requestId.slice(HOVER_REQUEST.length)) >= known.since) known.state = stateKey(step.reached)
    return
  }
  // A return's answer, from the frame it was sent to.
  if (data.type === 'tlda-hover-return-result') {
    for (const frame of [deckFrame(data.shapeId), stepped?.frame ?? null]) {
      const pending = frame ? pendingReturns.get(frame) : undefined
      if (!frame || !pending || data.requestId !== pending.requestId || !fromStepDocument(event, frame, pending.step)) continue
      pendingReturns.delete(frame)
      for (const waiter of pending.waiters.splice(0)) waiter()
    }
    return
  }
  if (data.type !== 'tlda-fragment-state') return
  const frame = deckFrame(data.shapeId)
  if (!frame || event.source !== frame.contentWindow) return
  dropIfFrameMoved()
  const known = hoverStates.get(frame)
  // `cause` names the command whose carrying out sent the report, including
  // Reveal's own events while it ran; `requestId` only the command answered.
  const cause = typeof data.cause === 'string' ? data.cause : typeof data.requestId === 'string' ? data.requestId : null
  // A frame loading, or the app replaying its fragments: no reader did this.
  if (cause === FRAME_LOAD || cause?.startsWith(FRAGMENT_RESTORE)) return
  if (cause?.startsWith(HOVER_REQUEST)) {
    const seq = Number(cause.slice(HOVER_REQUEST.length))
    if (known && !known.foreignSince && seq >= known.since && typeof data.indexh === 'number' && typeof data.current === 'number') {
      known.state = stateKey({ indexh: data.indexh, indexv: data.indexv || 0, current: data.current })
    }
    return
  }
  // The deck reported again at exactly the hover's state, under no command:
  // nothing moved it.
  if (known?.state && typeof data.indexh === 'number' && typeof data.current === 'number'
    && stateKey({ indexh: data.indexh, indexv: data.indexv || 0, current: data.current }) === known.state) return
  // Someone else's change: the following no longer reads the deck as the hover's.
  if (known) { known.foreignSince = true; known.state = null }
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
  dropIfFrameMoved()
  if (returnWatch !== null) window.clearInterval(returnWatch)
  returnWatch = null
  const done = stepped
  stepped = null
  if (!done) return
  done.detach()
  if (done.cancelled || !done.before || !done.step || !done.frame) return
  // A different document in the frame now: the step was not taken in it.
  if (frameDocument(done.frame) !== done.step.doc) return
  // Decided in the frame when it is carried out, behind the step: back only
  // if the deck is still exactly where that step put it.
  const requestId = `${HOVER_REQUEST}${++requestSeq}`
  pendingReturns.set(done.frame, { requestId, step: done.step, before: done.before, waiters: [] })
  done.frame.contentWindow?.postMessage({ type: 'tlda-hover-return', requestId, step: done.step.requestId, to: done.before }, '*')
}

async function hoverSteps(): Promise<boolean> {
  const { getPref } = await import('./preferences')
  return getPref('source-hover-fragment-step') !== false
}

/**
 * Show the slide in the annotation viewer, beside `near` (the hovered text).
 * At a fragment step, and with stepping on (Editor settings), the visible deck
 * frame is stepped there, and stepped back when the viewer closes. The viewer
 * itself shows the slide's region; it is not given a fragment step.
 */
export async function showSlide(found: FoundSlide, near: ClientRect, source: string) {
  const { box } = found
  // The viewer opens for a known reader on this device. Without one nothing
  // opens, and so nothing is stepped that nothing would put back.
  const owner = isDeviceReady() ? { userId: getHumanId() || '', deviceId: getDeviceId() || '' } : null
  if (!owner?.userId || !owner.deviceId) return
  // While a build is being prepared, or on a deck this page cannot read, the
  // deck is not stepped.
  const frame = deckFrame(box.shapeId)
  const step = found.step !== null && !!frame && !!frameDocument(frame) && !preparingFor(box.shapeId) && await hoverSteps() ? found.step : null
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
  dropIfFrameMoved()
  if (preparingFor(box.shapeId)) return
  const frame = deckFrame(box.shapeId)
  const doc = frame ? frameDocument(frame) : null
  if (!frame || !doc) return
  if (!stepped || stepped.frame !== frame) {
    if (stepped) returnStep()
    const opened: SteppedDeck = { shapeId: box.shapeId, frame, before: frameState(frame), step: null, cancelled: false, detach: () => {} }
    opened.detach = watchReaderCamera(() => { opened.cancelled = true })
    stepped = opened
  }
  stepped.step = goTo(frame, doc, { indexh: box.indexh, indexv: box.indexv, current: step })
}

/**
 * A replacement for this shape's frame `outgoing` is starting to be prepared.
 * A hover step in force on that frame is put back now, on the frame still
 * showing, and the hover lets go of it; the viewer stays open. The frame
 * controller reads where the frame is before revealing the new one, so it
 * takes the reader's place. Another view's frame of the same shape is not
 * the one the hover steps, and its preparation does not touch the hover.
 */
export function deckRebuildStarting(_shapeId: string, outgoing: HTMLIFrameElement) {
  rebuilding.add(outgoing)
  dropIfFrameMoved()
  if (stepped?.frame === outgoing) returnStep()
}

/**
 * Resolves once the frame has answered the hover's return, so the frame
 * controller reads the frame's place with the return carried out or left
 * alone. A frame that never answers ends the wait after 2 s; its reads then
 * go through deckPlaceForSwap.
 */
export function deckFrameSettled(outgoing: HTMLIFrameElement): Promise<void> {
  const pending = pendingReturns.get(outgoing)
  if (!pending) return Promise.resolve()
  return new Promise<void>(resolve => {
    const timer = setTimeout(done, 2000)
    function done() { clearTimeout(timer); resolve() }
    pending.waiters.push(done)
  })
}

/**
 * The place the frame controller should take from the outgoing frame, for a
 * read of it that found `place`. While the hover's return to that frame is
 * unanswered, a frame at exactly the place the hover's step reached (as its
 * answer said) is where the return would put back: its place is the one
 * before the hover. Any other place, or a step never answered, is where the
 * reader left it.
 */
export function deckPlaceForSwap<T extends Place>(frame: HTMLIFrameElement | null, place: T | null): T | Place | null {
  const pending = frame ? pendingReturns.get(frame) : undefined
  const reached = pending?.step.reached
  if (!pending || !reached || !place || !samePlace(place, reached)) return place
  return pending.before
}

/** The replacement for `outgoing` was committed, failed or set aside. */
export function deckRebuildEnded(_shapeId: string, outgoing: HTMLIFrameElement) {
  rebuilding.delete(outgoing)
}

/**
 * A frame of this shape was committed: a replacement, or a new document in
 * the same frame. If it is the shape's frame, the one the hover steps,
 * nothing the hover held for the document before it carries over: no return
 * is sent into a document it was not taken in.
 */
export function deckFrameCommitted(_shapeId: string, frame: HTMLIFrameElement) {
  hoverStates.delete(frame)
  pendingReturns.delete(frame)
  dropIfFrameMoved()
  if (stepped?.frame !== frame) return
  if (returnWatch !== null) window.clearInterval(returnWatch)
  returnWatch = null
  stepped.detach()
  stepped = null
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
