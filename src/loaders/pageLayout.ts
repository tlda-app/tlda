import { Box } from 'tldraw'
import { TARGET_WIDTH, PAGE_HEIGHT } from '../layoutConstants'

export type PageLayoutAxis = 'horizontal' | 'vertical'

/**
 * Union of all page bounds for the mount-time camera constraint. A 0-page
 * document has no first page to seed from: return a default page-sized box
 * so mount completes instead of throwing on pages[0].
 */
export function initialCameraBounds(pages: Array<{ bounds: Box }>): Box {
  return pages.reduce(
    (acc, page) => acc.union(page.bounds),
    pages[0]?.bounds.clone() ?? new Box(0, 0, TARGET_WIDTH, PAGE_HEIGHT)
  )
}

export function layoutPageBounds(
  pages: Array<{ width: number; height: number }>,
  axis: PageLayoutAxis,
  gap: number,
): Box[] {
  let offset = 0
  const crossSize = axis === 'vertical'
    ? Math.max(0, ...pages.map(page => page.width))
    : 0

  return pages.map(page => {
    const bounds = axis === 'horizontal'
      ? new Box(offset, 0, page.width, page.height)
      : new Box((crossSize - page.width) / 2, offset, page.width, page.height)
    offset += (axis === 'horizontal' ? page.width : page.height) + gap
    return bounds
  })
}
