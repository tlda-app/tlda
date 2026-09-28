import assert from 'node:assert/strict'
import test from 'node:test'

const { computeFleetHudDefaultAnchor } = await import('../src/overlays/fleet-hud-anchor.ts')

// The deck placement rule, at the layer that actually decides screen placement.
//
// `computeFleetHudDefaultAnchor` returns the HUD camera offset. Its rule is one
// sentence, both axes: the layout's FAR edge lands one marginGap before the
// document's near edge on screen:
//
//     acrossFlow = docNearScreen - marginGap - farEdge
//     screen(farEdge) = farEdge + acrossFlow = docNearScreen - marginGap
//
// Skip, 2026-09-28, stated as a proportion: "bottom hud edge : top slide edge
// :: right hud edge : left chapter edge." The paper case is the reference and
// the deck case is it rotated — the first test below measures both gaps and
// requires them equal. "Above the deck not on top": the band must not overlap
// the slides.
//
// THAT IDENTITY IS WHAT app-tester MEASURED. On pic-dev `b3134a531` the deck's
// top edge sat at screen 0 and four of six panels reported `bottom: -55`. With
// marginGap 55 the rule predicts -55 exactly. At deck-top 0 there is no visible
// margin, so that measurement is now the rescue's rationale rather than the
// placement: the rule would put the band off screen, and the least-move rescue
// pins its top at the viewport top instead. The model below is therefore
// checked against the live surface rather than assumed.

const VIEWPORT_H = 834

/**
 * Screen span of the layout band, given the anchor's across-flow offset.
 *
 * THE ONE ASSUMPTION THIS SUITE CANNOT SEE. `bounds.y + acrossFlow` is a model
 * of how the anchor is projected, not something the tests observe. It is sound
 * today because `FleetHUD.tsx` hands `computeFleetHudDefaultAnchor` the same
 * `bounds` the layout was built from, so the `bounds.y` in the offset and the
 * `bounds.y` in the position are the same number and cancel exactly:
 *
 *     acrossFlow = docNearScreen - marginGap - farEdge
 *     screen bottom = farEdge + acrossFlow = docNearScreen - marginGap
 *
 * (or the rescue value, band top pinned at 0, when the rule top is off
 * screen). **If that projection ever stops being additive, or the anchor is
 * handed different bounds from the ones the band is drawn at, the cancellation
 * breaks and every test in this file stays green.** A test cannot catch that —
 * it is the model itself that would be wrong — so it is written down here
 * instead. The live signal is the same one that found the original defect:
 * panel `bottom` on a real deck.
 */
function screenSpan({ boundsNear, boundsExtent, acrossFlow }) {
  return { top: boundsNear + acrossFlow, bottom: boundsNear + boundsExtent + acrossFlow }
}

/** A horizontal deck: pages run across, so the margin axis is y. */
function deckAnchor({ boundsNear = 4000, boundsExtent = 667, docNearScreen = 0, marginGap = 55 } = {}) {
  const anchor = computeFleetHudDefaultAnchor({
    bounds: { x: 0, y: boundsNear, w: 900, h: boundsExtent },
    docNearScreen,
    flowAxis: 'x',
    screenPad: 8,
    marginGap,
  })
  // flowAxis 'x' pins x, so the across-flow offset is carried on cameraY.
  return { anchor, ...screenSpan({ boundsNear, boundsExtent, acrossFlow: anchor.cameraY }) }
}

/** A paper: pages run down, so the margin axis is x. The control. */
function paperAnchor({ boundsNear = -900, boundsExtent = 800, docNearScreen = 300, marginGap = 55 } = {}) {
  const anchor = computeFleetHudDefaultAnchor({
    bounds: { x: boundsNear, y: 0, w: boundsExtent, h: 700 },
    docNearScreen,
    flowAxis: 'y',
    screenPad: 8,
    marginGap,
  })
  // flowAxis 'y' pins y, so the across-flow offset is carried on panOffset.
  return { anchor, ...screenSpan({ boundsNear, boundsExtent, acrossFlow: anchor.panOffset }) }
}

test('PROPORTION: the deck gap equals the paper gap, both one marginGap', () => {
  // Skip's sentence as numbers: bottom-hud-edge : top-slide-edge must stand as
  // right-hud-edge : left-chapter-edge. Room above the strip here (deck top at
  // screen 800), so the rule applies unrescued.
  const deck = deckAnchor({ docNearScreen: 800 })
  assert.equal(deck.bottom, 800 - 55, 'deck far edge lands one marginGap above the strip top')
  assert.ok(deck.bottom < 800, 'above the deck, not on top of it')
  const paper = paperAnchor({ docNearScreen: 300 })
  assert.equal(paper.bottom, 300 - 55, 'paper far edge lands one marginGap left of the chapter')
  assert.equal(800 - deck.bottom, 55, 'deck gap is exactly marginGap')
  assert.equal(300 - paper.bottom, 55, 'paper gap is exactly marginGap')
  assert.equal(800 - deck.bottom, 300 - paper.bottom, 'the two ratios match')
})

test("his framing: the band sits in the canvas above the strip, on screen", () => {
  // His 5:38 shot parks the strip top ~288 down with empty canvas above. A
  // 200px band belongs at bottom 233, top 33: clear of the slides, fully
  // visible, no rescue.
  const { anchor, top, bottom } = deckAnchor({ docNearScreen: 288, boundsExtent: 200 })
  assert.equal(bottom, 288 - 55)
  assert.equal(top, 288 - 55 - 200)
  assert.ok(top >= 0 && bottom <= VIEWPORT_H, `band ${top}..${bottom} is on screen`)
  assert.equal(anchor.cameraY, 288 - 55 - (4000 + 200), 'pure rule, no rescue applied')
})

test('a deck band with room is visible and stays out of the slides', () => {
  const { top, bottom } = deckAnchor({ docNearScreen: 800 })
  assert.ok(bottom > 0, `band bottom ${bottom} must be below the viewport top`)
  assert.ok(top < VIEWPORT_H, `band top ${top} must be above the viewport bottom`)
  assert.ok(bottom < 800, `band bottom ${bottom} must clear the strip top`)
})

test('no room: the rescue pins the band top at the viewport top', () => {
  // Deck top at screen 0 — the b3134a531 regime. The unrescued rule predicts
  // bottom -55 (hardcoded here, not calling the function, so the live
  // measurement stays checked whatever the code does); the rescue moves the
  // least amount that brings the band back.
  const unrescuedBottom = 0 - 55
  assert.equal(unrescuedBottom, -55, 'app-tester, pic-dev b3134a531: four panels at -55')
  const { top, bottom } = deckAnchor({ docNearScreen: 0 })
  assert.equal(top, 0, 'band top pinned at the viewport top')
  assert.equal(bottom, 667, 'whole band back on screen')
})

test('the rescue is continuous: no jump at the boundary', () => {
  // Rule top hits 0 exactly at docNearScreen = marginGap + extent. One px
  // above the boundary the pure rule applies; one px below, the rescue — and
  // both put the band top at 0, so tracking across the boundary does not jump.
  // (The alternative — falling back to inside the slides — teleports ~776px
  // here, which is why the rescue pins up rather than re-placing down.)
  const boundsNear = 4000, boundsExtent = 667, marginGap = 55
  const boundary = marginGap + boundsExtent
  const above = deckAnchor({ boundsNear, boundsExtent, docNearScreen: boundary, marginGap })
  assert.equal(above.anchor.cameraY, boundary - marginGap - (boundsNear + boundsExtent), 'pure rule at the boundary')
  assert.equal(above.top, 0)
  const below = deckAnchor({ boundsNear, boundsExtent, docNearScreen: boundary - 1, marginGap })
  assert.equal(below.anchor.cameraY, -boundsNear, 'rescue just below the boundary')
  assert.equal(below.top, 0, 'same screen top — no jump')
})

test('strip scrolled above the viewport: the band stays visible', () => {
  const { top, bottom } = deckAnchor({ docNearScreen: -200 })
  assert.equal(top, 0)
  assert.ok(bottom > 0 && bottom <= VIEWPORT_H, 'band on screen over the slides')
})

test('CONTROL: the paper is untouched — its band still sits in the margin', () => {
  // Beside the document, far edge one marginGap before the near edge. This must
  // not move; a paper leaves the width and the placement already works.
  const { anchor, bottom } = paperAnchor({ docNearScreen: 300, marginGap: 55 })
  assert.equal(bottom, 300 - 55, 'far edge lands one marginGap before the document')
  assert.equal(anchor.panOffset, 300 - 55 - (-900 + 800))
})

test('CONTROL: the paper band is on screen, and stays on screen', () => {
  const { top, bottom } = paperAnchor()
  assert.ok(bottom > 0 && top < 1200, 'the paper control is visible before and after any change')
})
// --- Stored anchors --------------------------------------------------------
//
// `computeFleetHudDefaultAnchor` is the DEFAULT, and a stored anchor takes
// precedence over it — so changing the default without invalidating stored
// anchors fixes a fresh profile and leaves an existing one exactly as broken
// as before.
//
// And a live gate structurally cannot catch it: panels created moments before
// measurement carry fresh anchors. Skip positions his own panels, so he is
// precisely the person who would see no change at all.
//
// His own record is axis 'y' (a chapter tuning), so the deck bump below does
// not touch it: on chapters it still adopts, on decks it still re-derives.

const { ANCHOR_RULES, readStoredAnchor } = await import('../src/overlays/fleet-hud-anchor-rule.ts')

const paperAnchorMeta = { panOffset: 62, cameraY: 110, rule: 'flow-axis-1', axis: 'y' }
const staleDeckMeta = { panOffset: 62, cameraY: 110, rule: 'flow-axis-1', axis: 'x' }
const insideEraDeckMeta = { panOffset: 62, cameraY: 110, rule: 'deck-top-1', axis: 'x' }
const freshDeckMeta = { panOffset: 62, cameraY: 110, rule: ANCHOR_RULES.x, axis: 'x' }

test('a stored DECK anchor written under the old placement is rejected', () => {
  // Without this the fix is invisible to every existing deck: the stored anchor
  // wins over the corrected default and the band stays along the slides.
  assert.equal(readStoredAnchor(staleDeckMeta, 'x'), null)
  assert.equal(readStoredAnchor(staleDeckMeta, null), null, 'rejected with no flow axis supplied too')
})

test('a stored DECK anchor written under the along-top rule is rejected', () => {
  // The along-top era's own rule name. Its numbers place the band overlapping
  // the slides, which is the placement this change removes.
  assert.equal(readStoredAnchor(insideEraDeckMeta, 'x'), null)
  assert.equal(readStoredAnchor(insideEraDeckMeta, null), null)
})

test('a stored PAPER anchor survives — its placement rule did not change', () => {
  assert.deepEqual(readStoredAnchor(paperAnchorMeta, 'y'), { panOffset: 62, cameraY: 110 })
  assert.deepEqual(readStoredAnchor(paperAnchorMeta, null), { panOffset: 62, cameraY: 110 })
})

test('a deck anchor written under the new placement is honoured', () => {
  assert.deepEqual(readStoredAnchor(freshDeckMeta, 'x'), { panOffset: 62, cameraY: 110 })
})

test('invalidation is scoped: the deck bump did not take papers with it', () => {
  // The alternative — one global rule name — discards every paper anchor on
  // documents whose placement never moved. That cost is what b81326d6a avoided.
  assert.notEqual(ANCHOR_RULES.x, ANCHOR_RULES.y)
  assert.equal(ANCHOR_RULES.y, 'flow-axis-1', 'the paper rule name is unchanged')
  assert.equal(ANCHOR_RULES.x, 'deck-above-1', 'the deck rule name is the new one')
})

test('the axis guard still rejects an anchor whose document changed shape', () => {
  // A separate job from the rule guard: a deck that used to flow down carries a
  // 'y' anchor, which is not a position under 'x' whatever rule wrote it.
  assert.equal(readStoredAnchor(paperAnchorMeta, 'x'), null)
  const untagged = { panOffset: 62, cameraY: 110, rule: 'flow-axis-1' }
  assert.deepEqual(readStoredAnchor(untagged, 'y'), { panOffset: 62, cameraY: 110 }, 'untagged reads as y')
  assert.equal(readStoredAnchor(untagged, 'x'), null, 'and is not a position on a deck')
})

test('junk is not an anchor', () => {
  assert.equal(readStoredAnchor(null, 'x'), null)
  assert.equal(readStoredAnchor({}, 'x'), null)
  assert.equal(readStoredAnchor({ panOffset: 1, cameraY: 2 }, 'x'), null, 'no rule at all')
  assert.equal(readStoredAnchor({ panOffset: 1, cameraY: 2, rule: 'made-up', axis: 'x' }, 'x'), null)
})
