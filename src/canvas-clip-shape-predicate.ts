// A host predicate is an explicit contract, not a mode: when the caller names
// which shapes its pane shows, that predicate decides regardless of `readOnly`.
//
// The grading submission pane is the caller that needs this: it renders over the
// SAME editor/store it writes to, so `readOnly` is false (the pane takes draw
// input), but the pane must still show only the submitted page, its
// descendants, and this answer's marking layer. The old rule returned `undefined`
// — no filtering at all — whenever `readOnly` was false, which would put the
// whole workspace, solution pane included, in the submission pane.

import { FLEET_SHAPE_TYPES } from './shapes/fleet-panel-registry.ts'

export interface CanvasClipShapeLike {
  type: string
}

/**
 * Shapes drawn inside a document clip viewport (`AnnotationViewer`, `DocCard`):
 * document pages and canvas annotations, never cards, mini-chats, pills, or
 * fleet workspace panels. Mounting those inside a clip viewport re-ran their
 * mount effects (five deck-card HTML fetches and six mini-chat event fetches
 * on a single hover, testing 2026-11-16).
 */
export function isDocumentClipContentShape(shape: CanvasClipShapeLike): boolean {
  return (
    !FLEET_SHAPE_TYPES.has(shape.type) &&
    shape.type !== 'inline-doc' &&
    shape.type !== 'mini-chat' &&
    shape.type !== 'fleet-pill'
  )
}

export function createCanvasClipShapePredicate<T extends CanvasClipShapeLike>({
  lockCamera,
  readOnly,
  hostShapePredicate,
}: {
  lockCamera: boolean
  readOnly: boolean
  hostShapePredicate?: (shape: T) => boolean
}): ((shape: T) => boolean) | undefined {
  if (!lockCamera && !readOnly && !hostShapePredicate) return undefined

  return (shape: T) => {
    if (hostShapePredicate) return hostShapePredicate(shape)
    if (lockCamera) return false
    return true
  }
}
