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
import { documentPreviewTarget, slidePreviewTarget } from './fleet/reference-preview.mjs'
import { resolveSlideFrame, slidePlaceLabel } from './slideFramePlace'
import { resolveSourcePlace } from './sourceMap'
import { pdfToEditorCanvas } from './synctexAnchor'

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
  const numMatch = slideId.match(/^slide-(\d+)$/i)
  const wantedIndexH = numMatch ? Math.max(0, Number(numMatch[1]) - 1) : null
  for (const shape of deckShapes(editor)) {
    let path = ''
    try { path = new URL(shape.props?.url || '', 'https://tlda.invalid').pathname } catch { continue }
    if (path !== docPath) continue
    const box = htmlSlideCanvasBox(shape, editor.getShapePageBounds?.(shape.id), d => {
      const byId = slideId ? d.getElementById(slideId) : null
      if (byId) return byId
      if (wantedIndexH !== null) {
        return d.querySelector(`.scroll-page section[data-index-h="${wantedIndexH}"]`)
          || d.querySelectorAll('.scroll-page > section, .scroll-page section[data-index-h]')[wantedIndexH]
          || null
      }
      if (!slideId) {
        return d.querySelector('.scroll-page section[data-index-h="0"], .scroll-page > section')
      }
      return null
    })
    if (box) return { box, step: null }
  }
  return null
}

/**
 * The slide holding a source line of the deck page at `docPath`, on the
 * canvas. `file` is an included file the line is in; without it the line is
 * the page's own.
 */
export function slideForLine(docPath: string, line: number, file?: string): FoundSlide | null {
  const editor = mainEditor()
  if (!editor) return null
  for (const shape of deckShapes(editor)) {
    let path = ''
    try { path = new URL(shape.props?.url || '', 'https://tlda.invalid').pathname } catch { continue }
    if (path !== docPath) continue
    let marked: Element | null = null
    const box = htmlSlideCanvasBox(shape, editor.getShapePageBounds?.(shape.id), (d, pageFile) => {
      marked = htmlMarkedElementNear(d, pageFile, file || pageFile, line)
      return marked
    })
    if (box) return { box, step: fragmentStep(marked) }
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

/**
 * Show the slide a deck place link names (`/docs/<project>/<file>.html#<slide>`,
 * `#<slide>:frame-<n>` or `#L<line>`, a past build's route included) in the
 * annotation viewer, beside `near`. A deck of this build on the canvas shows
 * its slide live from the canvas; any other deck, another project's or a past
 * build's, shows the slide from its own page in a frame. A heading link into
 * a page that is not a deck shows that page at the heading. Answers whether
 * the viewer was opened: false for a link that names no place, one this page
 * may not load, and a line of a page that is not a slide deck. `stillWanted` is asked
 * after the page has been read: a hover that ended meanwhile opens nothing.
 */
export async function showAnySlidePreview(hrefOrTarget: string, near: ClientRect, ownerKey: string, stillWanted: () => boolean = () => true): Promise<boolean> {
  const sourcePlace = resolveSourcePlace(hrefOrTarget)
  if (sourcePlace) {
    const point = pdfToEditorCanvas(mainEditor(), sourcePlace.page, 0, sourcePlace.y)
    const owner = isDeviceReady() ? { userId: getHumanId() || '', deviceId: getDeviceId() || '' } : null
    if (point && owner?.userId && owner.deviceId && stillWanted()) {
      dispatchManagedAnnotationViewerRequest({
        surfaceKey: `${ownerKey}:source:${hrefOrTarget}`,
        bounds: { x: point.pageBounds.x, y: point.canvasY - 40 * point.scaleY, w: point.pageBounds.width, h: 200 * point.scaleY },
        shapeIds: [], label: `${sourcePlace.file}:${sourcePlace.line}`, chipRect: near,
        owner, source: ownerKey, viewport: { w: window.innerWidth, h: window.innerHeight },
      })
      return true
    }
  }
  const target = slidePreviewTarget(hrefOrTarget, window.location.href) || documentPreviewTarget(hrefOrTarget, window.location.href)
  if (!target) return false
  const { place } = target
  if (!target.version) {
    const found = place.kind === 'slide' ? slideForId(target.path, place.slideId) : slideForLine(target.path, place.line, place.file)
    if (found) {
      const frame = place.kind === 'slide' ? place.frame || 0 : 0
      await showSlide({ ...found, step: frame > 0 ? frame - 1 : found.step }, near, ownerKey)
      return true
    }
  }
  const owner = isDeviceReady() ? { userId: getHumanId() || '', deviceId: getDeviceId() || '' } : null
  if (!owner?.userId || !owner.deviceId) return false
  const framePlace = place.kind === 'slide'
    ? { kind: 'slide' as const, slideId: place.slideId, ...(place.frame ? { frame: place.frame } : {}) }
    : { kind: 'line' as const, line: place.line, ...(place.file ? { file: place.file } : {}) }
  const resolved = await resolveSlideFrame(target.path, framePlace)
  // A page that is not a deck shows a heading's section, and nothing else.
  if ((!resolved.deck && !resolved.section) || !stillWanted()) return false
  const mode = resolved.deck ? 'slide' as const : 'section' as const
  const what = mode === 'slide'
    ? slidePlaceLabel(framePlace)
    : (place.kind === 'slide' && place.slideId ? `section #${place.slideId}` : slidePlaceLabel(framePlace))
  const label = `${target.project}${target.version ? ` @ ${target.version.slice(0, 7)}` : ''} · ${target.file} · ${what}`
  dispatchManagedAnnotationViewerRequest({
    surfaceKey: `${ownerKey}:slide-frame:${target.href}`,
    bounds: { x: 0, y: 0, w: 1, h: 1 },
    shapeIds: [],
    label,
    chipRect: near,
    owner,
    source: ownerKey,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    // A slide at its own 16:9; a section at the viewer's usual size.
    size: mode === 'slide' ? { w: 640, h: 360 } : { w: 650, h: 450 },
    frame: {
      mode, path: target.path, href: target.href, place: framePlace,
      at: resolved.deck ? resolved.at : null,
      ...(resolved.deck && resolved.library ? { library: true } : {}),
      ...(resolved.deck && resolved.problem ? { problem: resolved.problem } : {}),
    },
  })
  return true
}

/**
 * Resolve a standalone anchor (`#exr-3`, `@exr-3`, `#<slide-slug>`) or slide
 * number (`Slide 4`, `slide 4, frame 2`) against the currently open HTML/deck
 * shape on the canvas when uniquely resolvable.
 */
export function resolveCanvasPlaceHref(kind: 'anchor' | 'slide-num', idOrSlide: string, frame?: number | null): string | null {
  const editor = mainEditor()
  if (!editor) return null
  const htmlShapes = (editor.getCurrentPageShapes?.() || [])
    .filter(shape => shape.type === 'html-page' && shape.props?.url)
    .sort((a, b) => Number(isDeckWritingShape(b)) - Number(isDeckWritingShape(a)))
  if (!htmlShapes.length) return null

  const routeOf = (shape: DeckShape): string | null => {
    try {
      const p = new URL(shape.props?.url || '', 'https://tlda.invalid').pathname
      return p.startsWith('/docs/') ? p : null
    } catch {
      return null
    }
  }

  if (kind === 'slide-num') {
    const decks = deckShapes(editor)
    const chosen = decks[0] || (htmlShapes.length === 1 ? htmlShapes[0] : null)
    const route = chosen ? routeOf(chosen) : null
    if (!route) return null
    return `${route}#slide-${idOrSlide}${frame && frame > 0 ? `:frame-${frame}` : ''}`
  }

  const anchorId = idOrSlide.replace(/^[@#]+/, '')
  if (!anchorId) return null
  for (const shape of htmlShapes) {
    const doc = htmlIframeElements.get(shape.id)?.contentDocument
    if (doc && doc.getElementById(anchorId)) {
      const route = routeOf(shape)
      if (route) return `${route}#${anchorId}`
    }
  }
  const uniqueRoutes = [...new Set(htmlShapes.map(routeOf).filter((r): r is string => !!r))]
  if (uniqueRoutes.length === 1) {
    return `${uniqueRoutes[0]}#${anchorId}`
  }
  return null
}

/** The `/docs/<project>/<deck>.html` route for a `.qmd` source file. */
export function deckRouteForSourceFile(file: string, projectName?: string | null): string | null {
  const wanted = normalizeSourceFile(file)
  if (!wanted) return null
  const editor = mainEditor()
  if (editor) {
    for (const shape of deckShapes(editor)) {
      let path = ''
      try { path = new URL(shape.props?.url || '', 'https://tlda.invalid').pathname } catch { continue }
      if (!path.startsWith('/docs/')) continue
      const doc = htmlIframeElements.get(shape.id)?.contentDocument
      if (normalizeSourceFile(shape.props?.source || '') === wanted || (doc && htmlDocumentHasSourceFile(doc, wanted))) {
        return path
      }
    }
    const routes = deckPageRoutes()
    if (routes.length === 1 && /\.qmd$/i.test(wanted)) return routes[0]
  }
  if (projectName && /\.qmd$/i.test(wanted)) {
    const htmlRel = wanted.replace(/\.qmd$/i, '.html').split('/').map(encodeURIComponent).join('/')
    return `/docs/${encodeURIComponent(projectName)}/${htmlRel}`
  }
  return null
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
