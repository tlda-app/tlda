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

function deckFrame(shapeId: string) {
  return htmlIframeElements.get(shapeId) || null
}

/** The frame's shown fragments, as the editor's following reads them. */
export function deckFragmentsKey(shapeId: string): string {
  return Array.from(deckFrame(shapeId)?.contentDocument?.querySelectorAll('.fragment.visible') || [])
    .map(el => `${el.closest('section')?.id}:${el.getAttribute('data-fragment-index')}`)
    .join('|')
}

/**
 * Show the slide in the annotation viewer, beside `near` (the hovered text).
 * A hover never moves the live deck (Skip, chat#10448947: "show slide only").
 * The slide's address and fragment step travel with the viewer, so its Go
 * takes the deck there.
 */
export function showSlide(found: FoundSlide, near: ClientRect, source: string) {
  const { box, step } = found
  const owner = isDeviceReady() ? { userId: getHumanId() || '', deviceId: getDeviceId() || '' } : null
  if (!owner?.userId || !owner.deviceId) return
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
    deckPlace: { shapeId: box.shapeId, indexh: box.indexh, indexv: box.indexv, step },
    owner,
    source,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  })
}

/**
 * Take the live deck to a slide and, when given, that many of its fragment
 * steps: the viewer's Go. The deck's bridge (server/lib/html-injector.mjs)
 * carries both commands out in order; a slide with fewer fragments stops at
 * its last. Without a step the slide opens at the start of its fragments.
 */
export function goToDeckPlace(place: { shapeId: string; indexh: number; indexv: number; step: number | null }) {
  const target = deckFrame(place.shapeId)?.contentWindow
  if (!target) return false
  target.postMessage({ type: 'tlda-slide-goto', indexh: place.indexh, indexv: place.indexv }, '*')
  target.postMessage({ type: 'tlda-fragment-goto', indexh: place.indexh, indexv: place.indexv, current: place.step ?? 0 }, '*')
  return true
}

export function hideSlide() {
  dispatchManagedAnnotationViewerHide()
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
