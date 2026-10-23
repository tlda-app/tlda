import assert from 'node:assert/strict'
import test from 'node:test'

const { ANCHOR_RULES, hudAnchorBoundsOnScreen, readStoredAnchor } = await import('../src/overlays/fleet-hud-anchor-rule.ts')

// The stuck off-screen HUD anchor, as a viewport verdict.
//
// Recorded on the unused proof-deck copy `normality-chip-review-45d6` at
// 1200x834: the anchor record `shape:fleet-hud-anchor--fleet_8a8a3c44--b6e71e5a`
// carries panOffset 13467, cameraY -40131.788436886 under rule `deck-above-1` /
// axis `x`. On arrival the main camera restores correctly to y204.8 while the
// panels sit at bottoms [-528.79, -166.79, -312.79, -166.79, -166.79, -166.79]
// — 0 of 6 on screen, 3 of 3 arrival-only reloads. The overlay zoom is locked
// at 1, so screen position is additive (bounds + anchor): hudCamera +32px moved
// every panel bottom +32px.
//
// The fleet box below is read back from those same panels: screen rect minus
// hudCamera (13467, -40131.79). Left 100-13467 = -13367, right 1070-13467 =
// -12397 (w 970); top -750.79+40131.79 = 39381, bottom -166.79+40131.79 = 39965
// (h 584). The healthy anchor is read back the same way from the
// pre-navigation state (panels at top -472, bottom 111.8): cameraY -39853.2.
// Every number here is measured, not constructed: the test fails if the
// projection stops being additive, because the verdicts below stop matching
// the recorded bottoms.

// The recorded stuck record, verbatim.
const RECORDED_META = { panOffset: 13467, cameraY: -40131.788436886, rule: 'deck-above-1', axis: 'x' }
// The fleet box those panels occupy in page space.
const RECORDED_BOUNDS = { x: -13367, y: 39381, w: 970, h: 584 }
// The healthy pre-navigation anchor for the same box and viewport.
const HEALTHY_ANCHOR = { panOffset: 13467, cameraY: -39853.2 }
const VIEWPORT = { w: 1200, h: 834 }

test('the recorded anchor is a valid stored position (rule and axis pass)', () => {
  // The guards must not hide behind provenance: this record reads clean under
  // the current rule, so only the viewport verdict below can reject it. A test
  // that passes because no anchor was loaded proves nothing.
  assert.deepEqual(readStoredAnchor(RECORDED_META, 'x'), { panOffset: 13467, cameraY: -40131.788436886 })
  assert.equal(ANCHOR_RULES.x, 'deck-above-1')
})

test('the recorded anchor maps its fleet box fully outside the viewport', () => {
  // Screen rect: left 100, top -750.79, right 1070, bottom -166.79. Bottom
  // -166.79 matches the tallest recorded panel bottom exactly.
  const stored = readStoredAnchor(RECORDED_META, 'x')
  assert.ok(stored, 'recorded meta must load as an anchor')
  assert.equal(hudAnchorBoundsOnScreen(stored, RECORDED_BOUNDS, VIEWPORT), false)
  const bottom = RECORDED_BOUNDS.y + stored.cameraY + RECORDED_BOUNDS.h
  assert.ok(Math.abs(bottom - -166.788436886) < 1, `box bottom ${bottom} must match the recorded -166.79`)
})

test('the healthy anchor for the same box and viewport is on screen', () => {
  // Screen rect: left 100, top -472.2, right 1070, bottom 111.8. Bottom 111.8
  // matches the tallest pre-navigation panel bottom: this is the state the
  // restore guard must recover to, not an invented passing case.
  assert.equal(hudAnchorBoundsOnScreen(HEALTHY_ANCHOR, RECORDED_BOUNDS, VIEWPORT), true)
  const bottom = RECORDED_BOUNDS.y + HEALTHY_ANCHOR.cameraY + RECORDED_BOUNDS.h
  assert.ok(Math.abs(bottom - 111.8) < 1, `box bottom ${bottom} must match the recorded 111.8`)
})

test('one pixel of intersection counts as on screen', () => {
  // The verdict matches the production visibility sampler (rect.bottom > 0,
  // rect.right > 0, rect.left < innerWidth, rect.top < innerHeight): an edge
  // exactly on the boundary is outside, one pixel in is inside.
  const box = { x: 0, y: 0, w: 100, h: 100 }
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 0, cameraY: -100 }, box, VIEWPORT), false, 'bottom exactly 0 is outside')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 0, cameraY: -99 }, box, VIEWPORT), true, 'bottom 1 is inside')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: -100, cameraY: 0 }, box, VIEWPORT), false, 'right exactly 0 is outside')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: -99, cameraY: 0 }, box, VIEWPORT), true, 'right 1 is inside')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 1200, cameraY: 0 }, box, VIEWPORT), false, 'left exactly at width is outside')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 1199, cameraY: 0 }, box, VIEWPORT), true, 'left 1px in is inside')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 0, cameraY: 834 }, box, VIEWPORT), false, 'top exactly at height is outside')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 0, cameraY: 833 }, box, VIEWPORT), true, 'top 1px in is inside')
})

test('non-finite and empty inputs are off screen, never a position', () => {
  const box = { x: 0, y: 0, w: 100, h: 100 }
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: NaN, cameraY: 0 }, box, VIEWPORT), false)
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 0, cameraY: Infinity }, box, VIEWPORT), false)
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 0, cameraY: 0 }, { x: 0, y: 0, w: 0, h: 100 }, VIEWPORT), false, 'zero width')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 0, cameraY: 0 }, { x: 0, y: 0, w: 100, h: 0 }, VIEWPORT), false, 'zero height')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 0, cameraY: 0 }, box, { w: 0, h: 834 }), false, 'zero viewport width')
  assert.equal(hudAnchorBoundsOnScreen({ panOffset: 0, cameraY: 0 }, box, { w: 1200, h: 0 }), false, 'zero viewport height')
})

test('the pinned-axis check alone cannot see the recorded loss', () => {
  // Why the old heal never fired: `hudStillReachable` measures only the axis
  // the HUD is pinned to (the flow axis, x on a deck). The recorded box sits
  // at screen x 100..1070 — fully inside 0..1200 — so the pinned verdict is
  // reachable while every panel is above the viewport. This pins down the
  // reason the 2D guard exists; it is not a second implementation of it.
  const stored = readStoredAnchor(RECORDED_META, 'x')
  assert.ok(stored)
  const near = RECORDED_BOUNDS.x + stored.panOffset
  const far = near + RECORDED_BOUNDS.w
  assert.ok(far > 0 && near < VIEWPORT.w, `pinned-axis span ${near}..${far} reads reachable on a 1200 wide viewport`)
})
