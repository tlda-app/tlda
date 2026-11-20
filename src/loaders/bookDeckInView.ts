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

import { deckLayout, type DeckLayout, type DeckSlide } from './deckLayout'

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

const liveDeckLayouts = new Map<string, DeckLayout>()

export function recordLiveDeckLayout(shapeId: string, layout: DeckLayout): void {
  if (!shapeId) return
  liveDeckLayouts.set(shapeId, layout)
}

export function clearLiveDeckLayout(shapeId: string): void {
  if (!shapeId) return
  liveDeckLayouts.delete(shapeId)
}

export function getLiveDeckLayout(shapeId: string): DeckLayout | null {
  return liveDeckLayouts.get(shapeId) ?? null
}

export interface ViewerDeckShapeRecord {
  id: string
  type?: string
  parentId?: string
  x: number
  y: number
  props?: { w?: number; h?: number }
  meta?: { managedKind?: unknown; canonicalDeckShapeId?: unknown } | null
}

export interface ViewerDeckResolution {
  pageNumber: number
  sourceFile?: string
  slide: InViewDeckSlide
}

function slideOverlapArea(
  pageBounds: { x: number; y: number; w: number; h: number },
  layout: DeckLayout,
  slideIndex: number,
  viewport: InViewBounds,
): number {
  if (!layout.stripWidth || !layout.stripHeight) return 0
  const r = layout.rects.find(rect => rect.index === slideIndex)
  if (!r) return 0
  const sx = pageBounds.w / layout.stripWidth
  const sy = pageBounds.h / layout.stripHeight
  const minX = pageBounds.x + r.x * sx
  const minY = pageBounds.y + r.y * sy
  const maxX = minX + r.width * sx
  const maxY = minY + r.height * sy
  const w = Math.min(viewport.maxX, maxX) - Math.max(viewport.minX, minX)
  const h = Math.min(viewport.maxY, maxY) - Math.max(viewport.minY, minY)
  return w > 0 && h > 0 ? w * h : 0
}

function verticalMarginSlide(
  pageBounds: { x: number; y: number; w: number; h: number },
  layout: DeckLayout,
  slides: Array<{ index: number; title?: string; id?: string }>,
  viewport: InViewBounds,
): InViewDeckSlide | null {
  if (!layout.stripWidth || !layout.stripHeight || !layout.rects.length) return null
  const sx = pageBounds.w / layout.stripWidth
  const sy = pageBounds.h / layout.stripHeight
  const cx = (viewport.minX + viewport.maxX) / 2
  const cy = (viewport.minY + viewport.maxY) / 2
  const dx = Math.max(pageBounds.x - viewport.maxX, 0, viewport.minX - (pageBounds.x + pageBounds.w))
  if (dx > Math.max(pageBounds.w, layout.stripWidth * sx) * 2.5) return null
  if (cy < pageBounds.y - layout.rects[0].height * sy || cy > pageBounds.y + pageBounds.h + layout.rects[layout.rects.length - 1].height * sy) {
    return null
  }
  let best = layout.rects[0]
  let bestDy = Infinity
  for (const r of layout.rects) {
    const minY = pageBounds.y + r.y * sy
    const maxY = minY + r.height * sy
    const dy = Math.abs(cy - Math.max(minY, Math.min(cy, maxY)))
    if (dy < bestDy) {
      bestDy = dy
      best = r
    }
  }
  const minX = pageBounds.x + best.x * sx
  const maxX = minX + best.width * sx
  const minY = pageBounds.y + best.y * sy
  const maxY = minY + best.height * sy
  const near = !(viewport.maxX > minX && viewport.minX < maxX && viewport.maxY > minY && viewport.minY < maxY)
    && (Math.abs(cx - Math.max(minX, Math.min(cx, maxX))) > best.width * sx * 0.5 || bestDy > 0)
  const slide = slides.find(s => s.index === best.index)
  return { index: best.index, indexh: best.indexh, indexv: best.indexv, title: slide?.title, id: slide?.id, ...(near ? { near: true } : {}) }
}

/**
 * Resolve the slide in view across standalone decks, Writing-arrangement
 * vertical strips (`<shapeId>-writing`), and embedded book deck pages.
 */
export function resolveViewerDeckSlide(
  doc: {
    pages?: Array<{
      shapeId?: string
      bounds?: { x: number; y: number; w?: number; h?: number; width?: number; height?: number }
      source?: { file?: string } | null
      meta?: { materializedFile?: unknown } | null
    }>
    deckLayout?: DeckLayout | null
    slideInfo?: Array<{
      file?: string
      width?: number
      height?: number
      slides?: DeckSlide[]
      source?: { file?: string } | null
    }>
  },
  viewport: InViewBounds | null | undefined,
  options: {
    currentPageId?: string | null
    getShape?: (shapeId: string) => ViewerDeckShapeRecord | null | undefined
    getLiveLayout?: (shapeId: string) => DeckLayout | null
  } = {},
): ViewerDeckResolution | null {
  if (!viewport || !Array.isArray(doc.pages) || doc.pages.length === 0) return null
  const slideInfos = Array.isArray(doc.slideInfo) ? doc.slideInfo : []
  const getLive = options.getLiveLayout ?? getLiveDeckLayout
  const getShape = options.getShape

  let bestDirect = null as { res: ViewerDeckResolution; area: number } | null
  let bestNear = null as ViewerDeckResolution | null

  const consider = (
    pageIndex: number,
    sourceFile: string | undefined,
    bounds: { x: number; y: number; w: number; h: number },
    layout: DeckLayout,
    slides: DeckSlide[],
    isWritingVertical: boolean,
  ) => {
    const found = deckSlideInView(bounds, layout, slides, viewport)
      ?? (isWritingVertical ? verticalMarginSlide(bounds, layout, slides, viewport) : null)
    if (!found) return
    const res: ViewerDeckResolution = { pageNumber: pageIndex + 1, sourceFile, slide: found }
    if (!found.near) {
      const area = slideOverlapArea(bounds, layout, found.index, viewport)
      if (!bestDirect || area > bestDirect.area) {
        bestDirect = { res, area }
      }
    } else if (!bestNear) {
      bestNear = res
    }
  }

  doc.pages.forEach((page, pageIndex) => {
    const shapeId = page.shapeId || ''
    if (options.currentPageId && shapeId && getShape) {
      const rec = getShape(shapeId)
      if (rec?.parentId && rec.parentId !== options.currentPageId) return
    }
    const materializedFile = typeof page.meta?.materializedFile === 'string' ? page.meta.materializedFile : null
    const sourceFile = typeof page.source?.file === 'string' ? page.source.file : undefined
    const matchedInfo = materializedFile
      ? slideInfos.find(info => info.file === materializedFile && (info.slides?.length ?? 0) > 0)
      : sourceFile
        ? slideInfos.find(info => (info.source?.file === sourceFile || info.file === sourceFile) && (info.slides?.length ?? 0) > 0)
        : (doc.pages!.length === 1 && slideInfos.length > 0 ? slideInfos[0] : undefined)

    const slides = matchedInfo?.slides ?? []
    const slideW = matchedInfo?.width ?? 1290
    const slideH = matchedInfo?.height ?? 1000
    const primaryLive = shapeId ? getLive(shapeId) : null
    const primaryLayout = primaryLive
      ?? (doc.pages!.length === 1 && doc.deckLayout ? doc.deckLayout : null)
      ?? (slides.length > 0
        ? deckLayout(slides, { width: slideW, height: slideH })
        : null)
    if (!primaryLayout) return

    const resolvedSource = sourceFile || (typeof matchedInfo?.source?.file === 'string' ? matchedInfo.source.file : undefined)
    const primaryShape = shapeId && getShape ? getShape(shapeId) : null
    const pb = primaryShape && typeof primaryShape.x === 'number' && typeof primaryShape.y === 'number' && primaryShape.props?.w && primaryShape.props?.h
      ? { x: primaryShape.x, y: primaryShape.y, w: primaryShape.props.w, h: primaryShape.props.h }
      : page.bounds
        ? { x: page.bounds.x, y: page.bounds.y, w: page.bounds.w ?? page.bounds.width ?? 0, h: page.bounds.h ?? page.bounds.height ?? 0 }
        : null
    if (pb && pb.w > 0 && pb.h > 0) {
      consider(pageIndex, resolvedSource, pb, primaryLayout, slides, false)
    }

    if (shapeId && getShape) {
      const writingId = `${shapeId}-writing`
      const writingShape = getShape(writingId)
      if (
        writingShape &&
        writingShape.type === 'html-page' &&
        writingShape.meta?.managedKind === 'deck-writing' &&
        writingShape.meta?.canonicalDeckShapeId === shapeId &&
        (!options.currentPageId || !writingShape.parentId || writingShape.parentId === options.currentPageId)
      ) {
        const writingLayout = getLive(writingId)
          ?? (slides.length > 0
            ? deckLayout(slides, { width: slideW, height: slideH, mode: 'vertical', gap: 1 })
            : null)
        const ww = writingShape.props?.w ?? writingLayout?.stripWidth ?? 0
        const wh = writingShape.props?.h ?? writingLayout?.stripHeight ?? 0
        if (writingLayout && ww > 0 && wh > 0) {
          consider(pageIndex, resolvedSource, { x: writingShape.x, y: writingShape.y, w: ww, h: wh }, writingLayout, slides, true)
        }
      }
    }
  })

  return bestDirect?.res ?? bestNear
}
