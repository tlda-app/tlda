// anchoredBottomEps — the two radii for the anchored chat list's bottom.
//
// One radius cannot serve both decisions, and 9/28–9/29 proved it in both
// directions: at 1px, follow dropped on 29-40px excursions and stranded
// arrivals until Skip nudged back to within 5px; at 40px, a deliberate
// 30px scroll up still read as "at the bottom" and the next arrival
// yanked him back to the tail ("someone made the snapping to bottom
// radius bigger"). So leaving follow is tight and direction-driven, while
// the cosmetic cases keep the wide radius:
//
// - TIGHT (1px): departures. Scrolling UP past this arms a departure.
//   Direction of motion decides, not distance — Skip, 9/29: "make it
//   direction of motion sensitive."
// - WIDE (40px): arrivals and the cosmetics that must not take control away
//   from him — a downward gesture reaching this is bottom-bound and
//   re-engages (9/30: a 5px arrival landing stranded every glide that
//   stopped 6px short), plus the go-to-bottom button, the goToTail settle,
//   the persisted tail record.
//
// A single home for both so the tests in FleetChatShape cannot drift
// apart, and so the split has a regression test. See
// tests/chat-bottom-tolerance.test.mjs.

// Base slack for LEAVING the tail, before the container's own bottom
// padding is added. Tight on purpose: being 30px up is a deliberate
// scroll and must read as departed. Sub-pixel noise never reaches the
// test — the scroll path ignores sub-half-pixel deltas, and the 250ms
// settle cancels the arm if he is back within this before it fires.
export const ANCHORED_FOLLOW_OFF_TOLERANCE_PX = 1

// Base slack for the at-bottom test, before the container's own bottom
// padding is added. Must cover one text line plus one trackpad glance:
// Skip's 9/28 telemetry showed follow flipping off on 29-40px excursions
// (about one line) during a live exchange, stranding arrivals below the
// viewport until he nudged back to within 5px. Genuine departures (his
// 300-900px reads) still exceed this by an order of magnitude.
export const ANCHORED_BOTTOM_TOLERANCE_PX = 40

function anchoredEps(base, paddingBottom) {
  return base + (Number(paddingBottom) || 0)
}

// The full at-bottom test: within the WIDE tolerance of the model tail,
// with the container's bottom padding added back (tailTop() subtracts it
// out of the viewport height, so without this the tail sits permanently
// paddingBottom short and every position reads as off-bottom).
export function isAnchoredAtBottom(top, tailTop, paddingBottom) {
  if (!Number.isFinite(top) || !Number.isFinite(tailTop)) return false
  return Math.abs(top - tailTop) <= anchoredEps(ANCHORED_BOTTOM_TOLERANCE_PX, paddingBottom)
}

// The departure test: past the TIGHT tolerance ABOVE the tail. Signed,
// not absolute — overshooting past the bottom is still the bottom, and
// must never read as leaving it.
export function isAnchoredDeparted(top, tailTop, paddingBottom) {
  if (!Number.isFinite(top) || !Number.isFinite(tailTop)) return false
  return (tailTop - top) > anchoredEps(ANCHORED_FOLLOW_OFF_TOLERANCE_PX, paddingBottom)
}
