import type { Editor, TLShape, TLShapeId } from 'tldraw'
import { isDeckWritingShape } from '../loaders/deckWriting'

type ShapeLike = {
  id?: TLShapeId
  type?: string
  meta?: {
    temporaryMarkdownColumn?: unknown
    foreignDocumentPage?: unknown
    spatialWorldDocument?: unknown
  }
}

function asShapeLike(value: unknown): ShapeLike {
  return value && typeof value === 'object' ? value as ShapeLike : {}
}

export function isDocumentPageShape(s: unknown): boolean {
  if (isDeckWritingShape(s)) return false
  const shape = asShapeLike(s)
  const type = shape.type
  if (type !== 'svg-page' && type !== 'html-page') return false
  if (shape.meta?.temporaryMarkdownColumn) return false
  if (shape.meta?.foreignDocumentPage) return false
  if (shape.meta?.spatialWorldDocument) return false
  // Auto-opened foreign pages predate the meta flag and still sit in live rooms;
  // do not migrate them in place, because writing to that room is what this fix
  // avoids. Matched narrowly on the -p<N> suffix useDocAutoOpen writes, so a
  // real project named foreign-* keeps its own -page-<N> pages.
  if (/^shape:foreign-.+-p\d+$/.test(String(shape.id || ''))) return false
  return true
}

export function isCanvasPageShape(s: unknown): boolean {
  const type = asShapeLike(s).type
  return type === 'svg-page' ||
    type === 'html-page' ||
    type === 'zoomable-image' ||
    type === 'image'
}

/**
 * Whether a document page that is not a deck overlaps the viewport: a
 * chapter, a paper page, a Markdown column. A deck is one document of a
 * project, so while another document is on screen the deck owns nothing --
 * not the navigator, its keys and controls, nor the HUD's geometry.
 */
export function nonDeckDocumentInView(editor: Editor): boolean {
  const viewport = editor.getViewportPageBounds()
  for (const shape of editor.getCurrentPageShapes()) {
    const type = shape.type as string
    if (type !== 'svg-page' && type !== 'html-page') continue
    if (isDeckWritingShape(shape)) continue
    // The strip, and the stale per-slide shapes rooms still carry beside it.
    const url = String((shape as { props?: { url?: unknown } }).props?.url || '')
    if (url.includes('_tldaDeck=1') || url.includes('_tldaH=')) continue
    const b = editor.getShapePageBounds(shape.id as TLShapeId)
    if (!b) continue
    if (Math.min(viewport.maxX, b.x + b.w) - Math.max(viewport.minX, b.x) <= 0) continue
    if (Math.min(viewport.maxY, b.y + b.h) - Math.max(viewport.minY, b.y) <= 0) continue
    return true
  }
  return false
}

/**
 * The deck strip in view, if any, standalone or inside a book.
 *
 * A deck inside a book is reached by panning, not by teleporting, so no wrap
 * ever re-points HUD geometry at it — while the chapter it sits beside keeps
 * the geometry (and the flow axis) to itself. The HUD then anchors to a
 * document edge 90k+ off screen with no recovery. Skip, 2026-09-28: a deck
 * flows horizontally and a chapter vertically; the axis is part of the format,
 * so the viewed deck is the geometry when it is viewed.
 *
 * Identification is declarative, not geometric: the one-doc strip URL carries
 * `_tldaDeck=1` (written by the slides/book-deck loaders, read as deckMode by
 * the injector bridge and by HtmlPageShape), while the stale per-slide shapes
 * on the same page carry `_tldaH/V`. No aspect test, so a one-slide deck
 * counts exactly like a thirty-slide one.
 *
 * Any viewport overlap resolves, not center containment: his working framing
 * parks the viewport center in the void with the strip at the frame edge
 * (2026-09-28 5:38 PM shot), and center containment answers nothing there.
 * The strip sits ~90k from the chapter, so overlap cannot dither between
 * them — the only shared view is fully zoomed out, where resolving the
 * strip is the acceptable answer and self-corrects on zoom-in.
 */
export function spatialDeckStripInView(editor: Editor): {
  shape: TLShape
  bounds: { x: number; y: number; w: number; h: number }
} | null {
  const viewport = editor.getViewportPageBounds()
  let best: {
    shape: TLShape
    bounds: { x: number; y: number; w: number; h: number }
    overlap: number
  } | null = null
  const candidates: Array<{ shape: TLShape; bounds: { x: number; y: number; w: number; h: number } }> = []
  for (const shape of editor.getCurrentPageShapes()) {
    const like = asShapeLike(shape)
    if (like.type !== 'html-page') continue
    const url = String((shape as { props?: { url?: unknown } }).props?.url || '')
    if (!url.includes('_tldaDeck=1')) continue
    const b = editor.getShapePageBounds(shape.id as TLShapeId)
    if (!b) continue
    candidates.push({ shape, bounds: { x: b.x, y: b.y, w: b.w, h: b.h } })
    const overlapW = Math.min(viewport.maxX, b.x + b.w) - Math.max(viewport.minX, b.x)
    if (overlapW <= 0) continue
    const overlapH = Math.min(viewport.maxY, b.y + b.h) - Math.max(viewport.minY, b.y)
    if (overlapH <= 0) continue
    const overlap = overlapW * overlapH
    if (!best || overlap > best.overlap) {
      best = { shape, bounds: { x: b.x, y: b.y, w: b.w, h: b.h }, overlap }
    }
  }
  if (!best) {
    // Another document on screen is the viewed document, however near a
    // deck's writing view may be: the deck owns only its own view.
    if (nonDeckDocumentInView(editor)) return null
    // A writer can pan fully into a side margin. Keep tracking the nearest
    // arrangement of that deck instead of reverting to the preview's top HUD.
    // Decks without a writing companion retain their existing overlap rule.
    const writing = candidates.filter(candidate => isDeckWritingShape(candidate.shape))
    if (!writing.length) return null
    const sourceIds = new Set(writing.map(candidate => (candidate.shape.meta as { canonicalDeckShapeId: string }).canonicalDeckShapeId))
    const paired = candidates.filter(candidate => isDeckWritingShape(candidate.shape) || sourceIds.has(candidate.shape.id))
    const cx = (viewport.minX + viewport.maxX) / 2
    const cy = (viewport.minY + viewport.maxY) / 2
    const distance = ({ bounds: b }: typeof paired[number]) =>
      Math.hypot(Math.max(b.x - cx, 0, cx - b.x - b.w), Math.max(b.y - cy, 0, cy - b.y - b.h))
    paired.sort((a, b) => distance(a) - distance(b))
    return paired[0] || null
  }
  return { shape: best.shape, bounds: best.bounds }
}

export function sendCanvasPageShapesToBack(editor: Editor) {
  const ids = editor.getCurrentPageShapes()
    .filter(isCanvasPageShape)
    .map(s => s.id as TLShapeId)
  if (ids.length > 0) editor.sendToBack(ids)
}
