import type { ClipBounds } from '../CanvasClipPanel'
import { crossAxis, type Axis } from '../shapes/document-flow-axis'

export type FleetHudDefaultAnchor = {
  panOffset: number
  cameraY: number
}

export function fleetHudAnchorForPersistence({
  flowAxis,
  baseAnchor,
  effectiveAnchor,
}: {
  flowAxis: Axis
  baseAnchor: FleetHudDefaultAnchor
  effectiveAnchor: FleetHudDefaultAnchor
}): FleetHudDefaultAnchor {
  return flowAxis === 'y'
    ? { panOffset: effectiveAnchor.panOffset, cameraY: baseAnchor.cameraY }
    : { panOffset: baseAnchor.panOffset, cameraY: effectiveAnchor.cameraY }
}

export function translateFleetHudAnchorForDocumentWrap({
  flowAxis,
  baseAnchor,
  dx,
  dy,
}: {
  flowAxis: Axis
  baseAnchor: FleetHudDefaultAnchor
  dx: number
  dy: number
}): FleetHudDefaultAnchor {
  return fleetHudAnchorForPersistence({
    flowAxis,
    baseAnchor,
    effectiveAnchor: {
      panOffset: baseAnchor.panOffset - dx,
      cameraY: baseAnchor.cameraY - dy,
    },
  })
}

/**
 * Where the HUD's camera sits.
 *
 * Skip: "the shapes on the HUD are in a fixed position relative to the fucking
 * screen in one direction and the slides in the other. Right? Like so it's not
 * a hack. It's just the fucking rule."
 *
 * In one sentence with no document type in it: **screen-fixed along the axis the
 * pages flow, document-fixed across it.**
 *
 * - Along the flow: the layout's near edge sits `screenPad` from the edge of the
 *   screen and stays there while you move through the document. You travel on
 *   this axis, so the HUD has to hold still on it.
 * - Across the flow: the layout's far edge sits `marginGap` before the
 *   document's near edge, projected to screen — it lives in the margin and moves
 *   with the document. Skip: "the distance between nearest lines — the margin for
 *   the document and the near edge for the layout."
 *
 * A paper flows down, so it is screen-fixed vertically and rides in the side
 * margin. A deck flows across, so it is screen-fixed horizontally and rides in
 * the margin above. Both are this function with a different axis; neither is a
 * case, and there is no branch on which kind of document it is. When the margin
 * itself is off screen — slides filling the viewport — a least-move rescue pins
 * the band top at the viewport top. That is visibility, not placement.
 *
 * Every term is read off the layout's own bounds, which is what lets it place a
 * layout whose shapes are somewhere unexpected rather than trusting a stored
 * number to still mean what it meant when it was written.
 */
export function computeFleetHudDefaultAnchor({
  bounds,
  nearMarginFarEdge,
  docNearScreen,
  flowAxis,
  screenPad,
  marginGap,
}: {
  bounds: ClipBounds
  /**
   * Far edge of the NEAR-margin group on the margin axis, in `bounds`' own
   * coordinate space. The near margin is the shapes between the document and
   * the edge the HUD is anchored to — everything whose far edge is at or before
   * the document's near edge. Omit it and the whole layout's far edge is used,
   * which is the same number for any layout living in one margin.
   */
  nearMarginFarEdge?: number
  /** The document's near edge on the margin axis, projected to screen. */
  docNearScreen: number
  flowAxis: Axis
  screenPad: number
  marginGap: number
}): FleetHudDefaultAnchor {
  const marginAxis = crossAxis(flowAxis)
  const alongFlow = screenPad - (flowAxis === 'x' ? bounds.x : bounds.y)
  // The edge that sits one marginGap before the document belongs to the NEAR
  // margin. Using the whole layout's far edge is the same thing for every
  // variant that lives in one margin, and wrong for the one that straddles:
  // both-margins puts a source editor past the document, so its bounding box's
  // far edge is on the FAR side — and anchoring that in the near margin drags
  // the entire arrangement, document-shaped gap and all, into the near margin.
  // Measured on a 13" at 1470x866: every panel 1347px left of where it belongs,
  // which is what Skip saw as "a nice two column layout in the left margin of my
  // document with a hole for my document to go in".
  const layoutNearEdge = marginAxis === 'x' ? bounds.x : bounds.y
  const layoutFarEdge = marginAxis === 'x' ? bounds.x + bounds.w : bounds.y + bounds.h
  const farEdge = nearMarginFarEdge ?? layoutFarEdge
  // One rule, both axes: the layout's FAR edge lands one marginGap BEFORE the
  // document's near edge — beside a paper, above a deck. Skip, 2026-09-28:
  // "bottom hud edge : top slide edge :: right hud edge : left chapter edge."
  // The paper case is the reference and this is it rotated.
  //
  // This used to except decks: a slide fills the viewport, so above the top
  // edge was off screen and the band went invisible. Measured on pic-dev
  // b3134a531: deck top at screen 0, panels at bottom -55, 0 of 6 on screen.
  // The exception put the band along the top, overlapping the slides — which is
  // what Skip then read as wrong: "above the deck not on top". So the rule
  // stands and the exception is gone; what replaces it is not placement but a
  // visibility rescue, below.
  let acrossFlow = docNearScreen - marginGap - farEdge
  if (marginAxis === 'y') {
    // The proportion presupposes a visible margin — the empty canvas above the
    // strip. When the slides fill the viewport there is no such band: the rule
    // puts the layout above the top edge of the screen. Rescue it by the least
    // move that brings it back — band top to the viewport top — rather than by
    // re-placing it inside the slides. Continuous at the boundary (rule top 0
    // meets rescue top 0), so tracking across it does not jump; and it never
    // drags the band over the middle of a slide, which is what the clamp below
    // did and why that clamp was removed.
    const top = layoutNearEdge + acrossFlow
    if (top < 0) acrossFlow = -layoutNearEdge
  }

  // The margin is where the layout WANTS to be. Being on screen is what it has
  // to be. Skip: "you also make a layout that actually works on a slideshow...
  // right now, have shit off my screen."
  //
  // A document only leaves a usable margin if it doesn't fill the viewport
  // across its flow. A portrait page doesn't, so a paper's layout sits beside it
  // and this changes nothing. A slide fills the screen, so the margin above it is
  // off the top — the rule is satisfied and the layout is invisible, which is not
  // a layout. So: place by the rule, then move the least amount that brings it
  // back on screen. Same sentence for both, and the margin still wins whenever
  // there is room for it.
  // No DOWNWARD clamp. I added one to stop the layout going off screen and it
  // did the opposite of what it was for: pushing the band toward the slide is
  // what puts the panels ON it. The rescue above is the other direction — the
  // band top stops at the viewport top and never travels past it toward the
  // slide middle. Skip: "what I'm currently experiencing is
  // the fucking two chats being almost perfectly overlaid on my fucking slide...
  // it is as if the bottom position of the chat is computed to be slightly above
  // the bottom position of the slide."
  //
  // The layout went off screen because it was 2.3x the size of the screen, not
  // because the rule was wrong. That cause is fixed — sized against the pinned
  // axis now — so the rule stands on its own: across the flow, the layout's far
  // edge sits one marginGap before the document's near edge, and it stays out of
  // the document instead of being dragged over it.
  return {
    panOffset: flowAxis === 'x' ? alongFlow : acrossFlow,
    cameraY: flowAxis === 'y' ? alongFlow : acrossFlow,
  }
}
