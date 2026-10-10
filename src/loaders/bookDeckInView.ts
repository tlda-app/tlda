/**
 * Which deck, if any, the viewport is on.
 *
 * A deck inside a book is a book page: it gets the navigator when any of it
 * is in view. The whole-document format check was a proxy for this that
 * stopped being true when decks got embedded in books; a viewport-center
 * check was the next proxy and it stranded the common framing — strip at the
 * viewport edge, center on empty canvas — with no navigator at all. In scroll
 * view Reveal renders no native controls of its own, so the navigator is the
 * only way to move and the condition is visibility, stated directly: a page
 * whose meta names a materialized deck file, whose slideInfo carries that
 * file's address space, intersecting the viewport.
 */

export interface InViewBounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
}

export interface InViewPage {
  bounds: InViewBounds
  meta?: { materializedFile?: unknown } | null
}

export interface InViewSlideInfo {
  file: string
  slides?: Array<unknown>
}

export function deckFileInView(
  pages: InViewPage[],
  slideInfo: InViewSlideInfo[] | undefined,
  viewport: InViewBounds,
): string | null {
  if (!slideInfo?.length) return null
  const withAddressSpace = new Set(
    slideInfo.filter(info => (info.slides?.length ?? 0) > 0).map(info => info.file),
  )
  if (withAddressSpace.size === 0) return null
  for (const page of pages) {
    const file = page.meta?.materializedFile
    if (typeof file !== 'string' || !withAddressSpace.has(file)) continue
    const b = page.bounds
    if (viewport.minX <= b.maxX && viewport.maxX >= b.minX && viewport.minY <= b.maxY && viewport.maxY >= b.minY) {
      return file
    }
  }
  return null
}

export interface InViewDeckSlide {
  index: number
  indexh: number
  indexv: number
  title?: string
  id?: string
  /** No slide is in view; this is the nearest one, within one slide's size. */
  near?: boolean
}

/**
 * Which slide of a deck the viewport is on: the slide whose box covers the
 * most of the viewport. When none is in view (looking just above or beside
 * the deck), the slide nearest the viewport's center, within one slide's size
 * of it, marked `near`. `pageBounds` is the deck page on the canvas; the
 * layout's rects are in the deck's own strip coordinates and are scaled onto
 * it. Null when no slide is in view or near.
 */
export function deckSlideInView(
  pageBounds: { x: number; y: number; w: number; h: number },
  layout: { rects: Array<{ index: number; indexh: number; indexv: number; x: number; y: number; width: number; height: number }>; stripWidth: number; stripHeight: number },
  slides: Array<{ index: number; title?: string; id?: string }>,
  viewport: InViewBounds,
): InViewDeckSlide | null {
  if (!layout.stripWidth || !layout.stripHeight) return null
  const sx = pageBounds.w / layout.stripWidth
  const sy = pageBounds.h / layout.stripHeight
  const cx = (viewport.minX + viewport.maxX) / 2
  const cy = (viewport.minY + viewport.maxY) / 2
  let inView: (typeof layout.rects)[number] | null = null
  let bestArea = 0
  let nearest: (typeof layout.rects)[number] | null = null
  let bestDistance = Infinity
  for (const r of layout.rects) {
    const minX = pageBounds.x + r.x * sx
    const minY = pageBounds.y + r.y * sy
    const maxX = minX + r.width * sx
    const maxY = minY + r.height * sy
    const w = Math.min(viewport.maxX, maxX) - Math.max(viewport.minX, minX)
    const h = Math.min(viewport.maxY, maxY) - Math.max(viewport.minY, minY)
    if (w > 0 && h > 0 && w * h > bestArea) {
      bestArea = w * h
      inView = r
    }
    const dx = Math.max(minX - cx, 0, cx - maxX)
    const dy = Math.max(minY - cy, 0, cy - maxY)
    const distance = Math.hypot(dx, dy)
    if (distance <= Math.max(r.width * sx, r.height * sy) && distance < bestDistance) {
      bestDistance = distance
      nearest = r
    }
  }
  const r = inView ?? nearest
  if (!r) return null
  const slide = slides.find(s => s.index === r.index)
  return { index: r.index, indexh: r.indexh, indexv: r.indexv, title: slide?.title, id: slide?.id, ...(inView ? {} : { near: true }) }
}
