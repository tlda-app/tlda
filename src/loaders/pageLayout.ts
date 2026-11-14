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

export type LivePageShapeGeometry = {
  x?: unknown
  y?: unknown
  props?: unknown
} | null | undefined

/**
 * Union of page bounds for camera constraints after a rebuild, preferring each
 * live shape's measured geometry (`x`, `y`, `props.w`, `props.h`) over the
 * static `page.bounds` from `page-info.json` so a Quarto page or deck whose
 * iframe measured wider/taller at runtime does not snap its camera constraint
 * bounds back to the initial unmeasured dimensions.
 */
export function liveCameraBounds<T extends { shapeId: string; bounds: Box }>(
  pages: ReadonlyArray<T>,
  getShape: (shapeId: T['shapeId']) => LivePageShapeGeometry,
): Box {
  return initialCameraBounds(pages.map(page => {
    const shape = getShape(page.shapeId)
    const props = shape?.props && typeof shape.props === 'object'
      ? (shape.props as { w?: unknown; h?: unknown })
      : null
    const x = typeof shape?.x === 'number' && Number.isFinite(shape.x) ? shape.x : page.bounds.x
    const y = typeof shape?.y === 'number' && Number.isFinite(shape.y) ? shape.y : page.bounds.y
    const w = typeof props?.w === 'number' && Number.isFinite(props.w) && props.w > 0
      ? props.w
      : page.bounds.w
    const h = typeof props?.h === 'number' && Number.isFinite(props.h) && props.h > 0
      ? props.h
      : page.bounds.h
    return { bounds: new Box(x, y, w, h) }
  }))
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
