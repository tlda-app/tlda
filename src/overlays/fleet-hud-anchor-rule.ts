// Whether a stored HUD anchor is still a position.
//
// Extracted from FleetHUD.tsx because it cannot be exercised there — the file
// pulls in tldraw and will not load outside a browser — and because the thing
// it decides is invisible on a fresh profile. Panels created moments before a
// gate carry fresh anchors, so a candidate that forgets stored ones passes the
// gate and fails for everyone who has used the surface before.

import type { Axis } from '../shapes/document-flow-axis'

/**
 * The placement rule a stored anchor was written under, per flow axis.
 *
 * An anchor is two numbers whose meaning comes entirely from the rule that
 * computed them. When that rule changes the numbers do not become
 * wrong-looking — they stay perfectly readable and mean something else, which
 * is worse. That is how a layout ends up below the slide it should sit above.
 *
 * **Per axis, because placement changes are per axis.** One global name forces
 * a choice with a cost either way: bump it and every paper anchor is discarded
 * along with the deck ones, on documents whose placement never moved; leave it
 * and an existing deck keeps the offscreen position the change exists to
 * repair. Neither is what the change means.
 *
 * This is the same reasoning `b81326d6a` used when it added the per-anchor
 * `axis` tag rather than bumping: invalidate exactly the anchors whose rule
 * actually changed. A deck's placement moved from along the top edge to above
 * it (2026-09-28, Skip's proportion), so `x` gets a new name and `y` keeps
 * the one it had. Anchors written under the along-top rule (`deck-top-1`)
 * are not positions under the above rule.
 *
 * Bump the name for an axis whenever that axis's placement rule changes.
 */
export const ANCHOR_RULES: Record<Axis, string> = {
  y: 'flow-axis-1',
  x: 'deck-above-1',
}

export interface StoredAnchor {
  panOffset: number
  cameraY: number
}

/**
 * Which anchor to hold after the flow axis changed under the HUD.
 *
 * A chapter flows vertically and a deck horizontally, so moving between them
 * swaps what the anchor's two numbers mean — pinned and ride trade roles and
 * the held values are not a position on the new axis. Skip, 2026-09-28: the
 * axis is part of the format, so a move between formats is a declared axis
 * change. Adopt the stored anchor when it was written under the new axis,
 * else re-derive the default. Single record, so only the last-visited axis
 * keeps a hand position; per-axis records are a follow-up, not this change.
 */
export function resolveAnchorAfterFlowFlip({
  storedMeta,
  flowAxis,
  defaultAnchor,
}: {
  storedMeta: unknown
  flowAxis: Axis
  defaultAnchor: StoredAnchor | null
}): { anchor: StoredAnchor; adopted: boolean } | null {
  const stored = readStoredAnchor(storedMeta, flowAxis)
  if (stored) return { anchor: stored, adopted: true }
  if (!defaultAnchor) return null
  return { anchor: defaultAnchor, adopted: false }
}

/**
 * Read a stored anchor, or `null` if it is not a position any more.
 *
 * Two guards, doing different jobs, and both are needed:
 *
 * - **the axis** rejects an anchor whose document changed shape underneath it.
 *   A deck used to be one page shape per slide running down and is now one
 *   running across; an anchor computed under `y` is not a position under `x`.
 * - **the per-axis rule** rejects one whose placement rule changed while the
 *   document's shape stayed the same. That is this change: decks moved from
 *   along the top edge to above it.
 *
 * The rule is checked against the axis the anchor was WRITTEN under, not the
 * document's current one — an anchor carries its own provenance, and one caller
 * has no flow axis to pass. An anchor with no axis predates the tag and is
 * treated as `y`, which is what every document was.
 */
/**
 * Whether the held anchor should track the deck tops instead of dead-reckoning.
 *
 * Dead-reckoning (anchor plus camera deltas) holds under pure pans but drifts
 * under zoom: the overlay zoom is locked while the document scales, and slide
 * advance refits z every step. So a derived deck default re-derives its
 * across-flow component from the live strip-top projection on every camera
 * update — until his first deliberate strip pan saves, which positions it and
 * stops the tracking. Papers keep dead-reckoning: theirs works. Adopted
 * anchors count as positioned: re-deriving those would discard his tuning.
 */
export function shouldTrackDeckTops(positioned: boolean, flowAxis: Axis): boolean {
  return !positioned && flowAxis === 'x'
}

export function readStoredAnchor(meta: unknown, flowAxis: Axis | null): StoredAnchor | null {
  const record = meta as { panOffset?: number; cameraY?: number; rule?: string; axis?: Axis } | null
  if (!record || record.panOffset === undefined) return null
  const writtenAxis: Axis = record.axis ?? 'y'
  if (record.rule !== ANCHOR_RULES[writtenAxis]) return null
  if (flowAxis && writtenAxis !== flowAxis) return null
  return { panOffset: record.panOffset, cameraY: record.cameraY as number }
}

export interface HudAnchorBounds {
  x: number
  y: number
  w: number
  h: number
}

export interface HudAnchorViewport {
  w: number
  h: number
}

/**
 * Whether an anchor leaves any fleet panel intersecting the viewport.
 *
 * The overlay zoom is locked at 1, so the screen position is additive: a shape
 * at page (x, y) paints at (x + panOffset, y + cameraY). Measured on the
 * proof-deck copy at 1200x834: hudCamera +32px moved every panel bottom +32px.
 *
 * Per panel, not per bounding box. The fleet box carries 20px of padding
 * (`computeFleetBoundsFromShapes`), so a box verdict counts an intersection
 * while every panel is still outside: the framed arrival measured anchor
 * cameraY -39974.76 with the tallest panel bottom at -9.76 — padded box
 * bottom +10.24, 0 of 6 panels inside — and the box verdict let that anchor
 * move and then kept it. Holes fail the same way (a both-margins layout's
 * document gap intersects while no panel does). "No panel inside" is the
 * contract, so panels are what is tested.
 *
 * This is the restore/save guard for the stuck off-screen anchor. The recorded
 * record `shape:fleet-hud-anchor--fleet_8a8a3c44--b6e71e5a` carries
 * panOffset 13467, cameraY -40131.79 under rule `deck-above-1`/axis `x`: on
 * arrival the main camera restores correctly to y204.8 while every panel sits
 * above the viewport — 0 of 6 on screen, 3 of 3 arrival-only reloads. The
 * pinned-axis heal (`hudStillReachable`) cannot see it: on a deck the pinned
 * axis is x and the loss is on y, which it deliberately ignores as "the
 * document scrolled away".
 *
 * Restore callers compare against a freshly derived default before rejecting:
 * when the document genuinely leaves no room (deck strip filling the viewport,
 * paper scrolled away) the default is off screen too, and the stored tuning is
 * kept. Only a stored anchor that is off screen while the default would be on
 * is stale. The save caller skips unconditionally — in particular the saved
 * anchor cannot move while no panel is inside the viewport: a deliberate
 * placement is always made while looking at it, so an off-screen save is
 * never chosen and there is nothing to compare. Unpositioned derived defaults
 * never pass through here — their off-screen-while-presenting state is the
 * documented behaviour, not a loss.
 */
export function hudAnyPanelOnScreen(
  anchor: StoredAnchor,
  panels: readonly HudAnchorBounds[],
  viewport: HudAnchorViewport,
): boolean {
  if (!Number.isFinite(anchor.panOffset) || !Number.isFinite(anchor.cameraY)) return false
  if (!(viewport.w > 0) || !(viewport.h > 0)) return false
  for (const panel of panels) {
    if (!Number.isFinite(panel.x) || !Number.isFinite(panel.y)) continue
    if (!(panel.w > 0) || !(panel.h > 0)) continue
    const left = panel.x + anchor.panOffset
    const top = panel.y + anchor.cameraY
    const right = left + panel.w
    const bottom = top + panel.h
    if (left < viewport.w && top < viewport.h && right > 0 && bottom > 0) return true
  }
  return false
}
