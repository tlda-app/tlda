// anchoredBottomEps — how close to the model tail counts as "at the bottom"
// for the anchored chat list's follow decision.
//
// A single home for the tolerance so the at-bottom tests in FleetChatShape
// (tail-mode transitions, go-to-bottom button, goToTail settle) cannot drift
// apart, and so the value has a regression test. See
// tests/chat-bottom-tolerance.test.mjs.

// Base slack for the at-bottom test, before the container's own bottom
// padding is added. Must cover one text line plus one trackpad glance:
// Skip's 9/28 telemetry showed follow flipping off on 29-40px excursions
// (about one line) during a live exchange, stranding arrivals below the
// viewport until he nudged back to within 5px. Genuine departures (his
// 300-900px reads) still exceed this by an order of magnitude.
export const ANCHORED_BOTTOM_TOLERANCE_PX = 40

// The full at-bottom test: within tolerance of the model tail, with the
// container's bottom padding added back (tailTop() subtracts it out of the
// viewport height, so without this the tail sits permanently paddingBottom
// short and every position reads as follow-off).
export function isAnchoredAtBottom(top, tailTop, paddingBottom) {
  if (!Number.isFinite(top) || !Number.isFinite(tailTop)) return false
  const eps = ANCHORED_BOTTOM_TOLERANCE_PX + (Number(paddingBottom) || 0)
  return Math.abs(top - tailTop) <= eps
}
