import type { Editor, TLShape } from 'tldraw'
import { isMyFleetShape } from './fleet-ownership'
import type { Axis } from './document-flow-axis'

export type WrapDocumentBounds = { x: number; y: number; w: number; h: number }

export type FleetLayoutWrapPanel = { id: string; x: number; y: number; w: number }

export type FleetLayoutWrapPlan = {
  /** How far the document's left edge moved. The camera translates by this. */
  dx: number
  /** How far the document's top edge moved. */
  dy: number
  moves: Array<{ id: string; x: number; y: number }>
}

/** Turn the margins with the document without rotating or resizing the panels.
 * Coordinates are screen pixels: HUD panels keep their size while the document
 * changes zoom. Keep each panel's distance from its document edge and its
 * centre along the flow; applying the reverse turn restores the same rectangle. */
export function turnFleetPanel(
  panel: WrapDocumentBounds,
  source: WrapDocumentBounds,
  target: WrapDocumentBounds,
  sourceAxis: Axis,
): { x: number; y: number } {
  const vertical = sourceAxis === 'y'
  const near = vertical ? source.x : source.y
  const span = vertical ? source.w : source.h
  const pNear = vertical ? panel.x : panel.y
  const pSpan = vertical ? panel.w : panel.h
  const targetNear = vertical ? target.y : target.x
  const targetSpan = vertical ? target.h : target.w
  const nextSpan = vertical ? panel.h : panel.w
  const before = pNear + pSpan / 2 < near + span / 2
  const across = before
    ? targetNear - (near - pNear - pSpan) - nextSpan
    : targetNear + targetSpan + (pNear - near - span)
  const along = vertical
    ? target.x + (panel.y + panel.h / 2 - source.y) - panel.w / 2
    : target.y + (panel.x + panel.w / 2 - source.x) - panel.h / 2
  return vertical ? { x: along, y: across } : { x: across, y: along }
}

/** Move each margin as a group, preserving the arrangement inside it.
 * Turning individual panels separates stacked rows according to their widths
 * and heights. The margin's bounding rectangle is what changes sides; the
 * panels retain their offsets within that rectangle. */
export function turnFleetPanels(
  panels: readonly (WrapDocumentBounds & { id: string })[],
  source: WrapDocumentBounds,
  target: WrapDocumentBounds,
  sourceAxis: Axis,
): Array<{ id: string; x: number; y: number }> {
  const vertical = sourceAxis === 'y'
  const before = (panel: WrapDocumentBounds) => vertical
    ? panel.x + panel.w / 2 < source.x + source.w / 2
    : panel.y + panel.h / 2 < source.y + source.h / 2
  return [true, false].flatMap(near => {
    const group = panels.filter(panel => before(panel) === near)
    if (!group.length) return []
    const x = Math.min(...group.map(panel => panel.x))
    const y = Math.min(...group.map(panel => panel.y))
    const bounds = { x, y,
      w: Math.max(...group.map(panel => panel.x + panel.w)) - x,
      h: Math.max(...group.map(panel => panel.y + panel.h)) - y,
    }
    const turned = turnFleetPanel(bounds, source, target, sourceAxis)
    return group.map(panel => ({ id: panel.id,
      x: panel.x + turned.x - x, y: panel.y + turned.y - y,
    }))
  })
}

/**
 * Plan the layout's move from one document to another.
 *
 * A panel's position is an offset from the document's edges, and that offset is
 * what survives navigation: a panel in the left margin keeps its distance from
 * the new document's LEFT edge, a panel in the right margin keeps its distance
 * from the new document's RIGHT edge. Two documents of different widths pull
 * those two margins apart, which is why the edge is what is preserved and not
 * the screen position.
 *
 * Vertically every panel moves with the top edge. A document's bottom is where
 * its page stack happens to end, not a margin.
 *
 * Same document in and out: every delta is zero and the plan is empty. The
 * no-op falls out of the rule; it is not a branch on document identity.
 */
export function planFleetLayoutWrap({
  panels,
  source,
  target,
  sourceCenterX = source.x + source.w / 2,
}: {
  panels: FleetLayoutWrapPanel[]
  source: WrapDocumentBounds
  target: WrapDocumentBounds
  /**
   * The document's centre in the panels' own frame, when that frame is offset
   * from `source` (a HUD the user has panned away from its default). Which
   * margin a panel is in is a screen fact; the deltas are not affected.
   */
  sourceCenterX?: number
}): FleetLayoutWrapPlan {
  const dx = target.x - source.x
  const dxRight = target.x + target.w - (source.x + source.w)
  const dy = target.y - source.y
  const moves: FleetLayoutWrapPlan['moves'] = []
  for (const panel of panels) {
    const panelDx = panel.x + panel.w / 2 <= sourceCenterX ? dx : dxRight
    if (panelDx === 0 && dy === 0) continue
    moves.push({ id: panel.id, x: panel.x + panelDx, y: panel.y + dy })
  }
  return { dx, dy, moves }
}

/**
 * Move this device's fleet panels so they wrap around `target` the way they
 * wrapped around `source`. Layout bookkeeping rather than a document edit, so
 * it stays off the undo stack like every other write to fleet layout state.
 */
export function wrapFleetLayoutAroundDocument(
  editor: Editor,
  source: WrapDocumentBounds,
  target: WrapDocumentBounds,
  includeShape: (shape: TLShape) => boolean = () => true,
  sourceCenterX?: number,
): FleetLayoutWrapPlan {
  const shapes = new Map<string, TLShape>()
  const panels: FleetLayoutWrapPanel[] = []
  for (const shape of editor.getCurrentPageShapes()) {
    if (!isMyFleetShape(shape) || !includeShape(shape)) continue
    const bounds = editor.getShapePageBounds(shape.id)
    if (!bounds) continue
    shapes.set(shape.id, shape)
    panels.push({ id: shape.id, x: shape.x, y: shape.y, w: bounds.w })
  }
  const plan = planFleetLayoutWrap({ panels, source, target, sourceCenterX })
  if (plan.moves.length > 0) {
    editor.run(() => {
      editor.updateShapes(plan.moves.map(move => ({
        id: move.id as TLShape['id'],
        type: shapes.get(move.id)!.type,
        x: move.x,
        y: move.y,
      })))
    }, { history: 'ignore' })
  }
  return plan
}
