import assert from 'node:assert/strict'
import test from 'node:test'

const { ANCHOR_RULES, hudAnyPanelOnScreen, readStoredAnchor } = await import('../src/overlays/fleet-hud-anchor-rule.ts')

// The stuck off-screen HUD anchor, as a per-panel viewport verdict.
//
// Two measured failures on the unused proof-deck copy
// `normality-chip-review-45d6` at 1200x834:
//
// 1. The recorded record `shape:fleet-hud-anchor--fleet_8a8a3c44--b6e71e5a`
//    carries panOffset 13467, cameraY -40131.788436886 under rule
//    `deck-above-1` / axis `x`. On arrival the main camera restores correctly
//    to y204.8 while the tallest panel bottom is -166.79 — 0 of 6 panels on
//    screen, 3 of 3 arrival-only reloads.
// 2. The framed arrival persisted cameraY -39974.761874386 with the tallest
//    panel bottom at -9.76 — still 0 of 6 inside — because the padded fleet
//    box (pad 20) intersected at bottom +10.24 and the box verdict let the
//    anchor move and then kept it. Per-panel is the contract; the box is not.
//
// Panels are the measured page bounds read back from screen rects minus
// hudCamera. The overlay zoom is locked at 1, so screen position is additive
// (panel + anchor): hudCamera +32px moved every panel bottom +32px. Every
// number below is measured, not constructed: the test fails if the projection
// stops being additive, because the verdicts stop matching the recorded
// bottoms.

// The recorded stuck record, verbatim.
const RECORDED_META = { panOffset: 13467, cameraY: -40131.788436886, rule: 'deck-above-1', axis: 'x' }
// The anchor persisted by the framed arrival, verbatim.
const FRAMING_ANCHOR = { panOffset: 13467, cameraY: -39974.761874386 }
// The healthy pre-navigation anchor for the same panels and viewport.
const HEALTHY_ANCHOR = { panOffset: 13467, cameraY: -39853.2 }
const VIEWPORT = { w: 1200, h: 834 }
// Panel page bounds whose union is x -13367, y 39381, w 970, h 584.
const PANELS = [
  { x: -13367, y: 39381, w: 157, h: 584 },
  { x: -13200, y: 39381, w: 157, h: 222 },
  { x: -13033, y: 39381, w: 313, h: 584 },
  { x: -12710, y: 39381, w: 313, h: 438 },
  { x: -12710, y: 39829, w: 313, h: 136 },
  { x: -13200, y: 39613, w: 157, h: 352 },
]
// The padded box production computes for those panels (pad 20).
const PADDED_BOUNDS = { x: -13387, y: 39361, w: 1010, h: 624 }

function maxBottom(anchor) {
  return Math.max(...PANELS.map((p) => p.y + p.h + anchor.cameraY))
}

test('the recorded anchor is a valid stored position (rule and axis pass)', () => {
  // The guards must not hide behind provenance: this record reads clean under
  // the current rule, so only the viewport verdict below can reject it. A test
  // that passes because no anchor was loaded proves nothing.
  assert.deepEqual(readStoredAnchor(RECORDED_META, 'x'), { panOffset: 13467, cameraY: -40131.788436886 })
  assert.equal(ANCHOR_RULES.x, 'deck-above-1')
})

test('the recorded anchor leaves every panel outside the viewport', () => {
  const stored = readStoredAnchor(RECORDED_META, 'x')
  assert.ok(stored, 'recorded meta must load as an anchor')
  assert.equal(hudAnyPanelOnScreen(stored, PANELS, VIEWPORT), false)
  assert.ok(Math.abs(maxBottom(stored) - -166.788436886) < 1, `tallest bottom ${maxBottom(stored)} must match the recorded -166.79`)
})

test('the healthy anchor for the same panels and viewport is on screen', () => {
  // Tallest bottom 111.8 matches the pre-navigation measurement: this is the
  // state the restore guard must recover to, not an invented passing case.
  assert.equal(hudAnyPanelOnScreen(HEALTHY_ANCHOR, PANELS, VIEWPORT), true)
  assert.ok(Math.abs(maxBottom(HEALTHY_ANCHOR) - 111.8) < 1, `tallest bottom ${maxBottom(HEALTHY_ANCHOR)} must match the recorded 111.8`)
})

test('the framing anchor is outside per panel even though the padded box intersects', () => {
  // The framed arrival's failure, pinned: tallest panel bottom -9.76 (0
  // inside) while the padded box bottom is +10.24 (box verdict: on screen).
  // A box-based guard accepts this anchor; the per-panel guard must not.
  assert.equal(hudAnyPanelOnScreen(FRAMING_ANCHOR, PANELS, VIEWPORT), false)
  assert.ok(Math.abs(maxBottom(FRAMING_ANCHOR) - -9.761874386) < 1, `tallest bottom ${maxBottom(FRAMING_ANCHOR)} must match the measured -9.76`)
  const paddedBottom = PADDED_BOUNDS.y + FRAMING_ANCHOR.cameraY + PADDED_BOUNDS.h
  assert.ok(paddedBottom > 0, `padded box bottom ${paddedBottom} must show the trap (intersects while no panel is inside)`)
})

test('one pixel of intersection counts as on screen', () => {
  // The verdict matches the production visibility sampler (rect.bottom > 0,
  // rect.right > 0, rect.left < innerWidth, rect.top < innerHeight): an edge
  // exactly on the boundary is outside, one pixel in is inside.
  const panel = [{ x: 0, y: 0, w: 100, h: 100 }]
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: -100 }, panel, VIEWPORT), false, 'bottom exactly 0 is outside')
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: -99 }, panel, VIEWPORT), true, 'bottom 1 is inside')
  assert.equal(hudAnyPanelOnScreen({ panOffset: -100, cameraY: 0 }, panel, VIEWPORT), false, 'right exactly 0 is outside')
  assert.equal(hudAnyPanelOnScreen({ panOffset: -99, cameraY: 0 }, panel, VIEWPORT), true, 'right 1 is inside')
  assert.equal(hudAnyPanelOnScreen({ panOffset: 1200, cameraY: 0 }, panel, VIEWPORT), false, 'left exactly at width is outside')
  assert.equal(hudAnyPanelOnScreen({ panOffset: 1199, cameraY: 0 }, panel, VIEWPORT), true, 'left 1px in is inside')
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: 834 }, panel, VIEWPORT), false, 'top exactly at height is outside')
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: 833 }, panel, VIEWPORT), true, 'top 1px in is inside')
})

test('non-finite and empty inputs are off screen, never a position', () => {
  const panel = [{ x: 0, y: 0, w: 100, h: 100 }]
  assert.equal(hudAnyPanelOnScreen({ panOffset: NaN, cameraY: 0 }, panel, VIEWPORT), false)
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: Infinity }, panel, VIEWPORT), false)
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: 0 }, [], VIEWPORT), false, 'no panels means none inside')
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: 0 }, [{ x: 0, y: 0, w: 0, h: 100 }], VIEWPORT), false, 'zero-width panel never counts')
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: 0 }, [{ x: 0, y: 0, w: 100, h: 0 }], VIEWPORT), false, 'zero-height panel never counts')
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: 0 }, panel, { w: 0, h: 834 }), false, 'zero viewport width')
  assert.equal(hudAnyPanelOnScreen({ panOffset: 0, cameraY: 0 }, panel, { w: 1200, h: 0 }), false, 'zero viewport height')
})

test('the pinned-axis check alone cannot see the recorded loss', () => {
  // Why the old heal never fired: `hudStillReachable` measures only the axis
  // the HUD is pinned to (the flow axis, x on a deck). The panels' union sits
  // at screen x 100..1070 — fully inside 0..1200 — so the pinned verdict is
  // reachable while every panel is above the viewport. This pins down the
  // reason the per-panel guard exists; it is not a second implementation.
  const stored = readStoredAnchor(RECORDED_META, 'x')
  assert.ok(stored)
  const near = -13367 + stored.panOffset
  const far = near + 970
  assert.ok(far > 0 && near < VIEWPORT.w, `pinned-axis span ${near}..${far} reads reachable on a 1200 wide viewport`)
})
