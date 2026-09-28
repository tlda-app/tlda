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
