/**
 * Which deck, if any, the viewport is on.
 *
 * A deck inside a book is a book page: it gets the navigator when it is the
 * page in view. The whole-document format check was a proxy for this that
 * stopped being true when decks got embedded in books, so the condition is
 * stated directly — a page whose meta names a materialized deck file, whose
 * slideInfo carries that file's address space, containing the viewport center.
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
  point: { x: number; y: number },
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
    if (point.x >= b.minX && point.x <= b.maxX && point.y >= b.minY && point.y <= b.maxY) {
      return file
    }
  }
  return null
}
