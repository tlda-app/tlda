import { shouldRenderLockedFleetViewportShape } from './fleet-viewport-predicate.ts'

export const CLASSROOM_DOCVIEW_PLAYBACK_VIEWPORT_ID = 'wm:classroom-docview-playback'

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
  // The existing placement control parks the doc-view below the document.
  // Its fixed viewport must disappear with it rather than follow it there.
  return documentBounds ? selected.filter(shape => shape.y <= documentBounds.maxBottom) : selected
}
