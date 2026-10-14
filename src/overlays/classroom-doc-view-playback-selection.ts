import { shouldRenderLockedFleetViewportShape } from './fleet-viewport-predicate.ts'

export const CLASSROOM_DOCVIEW_PLAYBACK_VIEWPORT_ID = 'wm:classroom-docview-playback'

export function classroomDocViewPlacement(shape: any): 'here' | 'above' | 'away' | null {
  if (!String(shape.id).endsWith('-app-local')) return null
  const placement = shape.meta?.classroomPlaybackPlacement
  return placement === 'here' || placement === 'above' || placement === 'away' ? placement : null
}

export function classroomDocViewPlaybackSelection(
  shapes: readonly any[],
  owner: { userId: string; deviceId: string },
  deviceReady = true,
  documentBounds?: { maxBottom: number } | null,
): any[] {
  if (!deviceReady) return []
  const owned = shapes.filter(shape => (
    shape.type === 'fleet-docview' &&
    shouldRenderLockedFleetViewportShape(shape, owner)
  ))
  const local = owned.find(shape => String(shape.id).endsWith('-app-local'))
  const selected = local ? [local] : owned
  // An explicit park stays parked when unfolding a solution grows the chapter.
  // Shapes placed before that intent was recorded still use their geometry.
  return selected.filter(shape => {
    const placement = classroomDocViewPlacement(shape)
    if (placement) return placement !== 'away'
    return !documentBounds || shape.y <= documentBounds.maxBottom
  })
}
