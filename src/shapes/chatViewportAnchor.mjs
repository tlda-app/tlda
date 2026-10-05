/**
 * Position for the bottom-anchored chat list.
 *
 * EXPERIMENT (exp/bottom-anchor-chat): Skip's bottom-anchor design from the
 * Oct 4 discussion — position is `tail` or `item+offset`, never a scalar
 * top, and no whole-history height sum exists anywhere on this path.
 *
 * Skip's invariant: "it's not just, like, nothing changes on your screen when
 * new messages arrive. That includes when it's static. That includes when
 * you're scrolling. The feel of scrolling also doesn't change when new messages
 * arrive. It's just the distance you have to scroll changes. That's the fucking
 * rule." Plus the experiment's governing rule: zero motion except when motion
 * is necessary — extent changes alone never move the viewport.
 *
 * Representation:
 * - `{ mode: 'tail' }` — the last item's bottom sits at the viewport bottom.
 *   Appending or growing at the bottom moves older rows upward by exactly the
 *   growth, which is the displacement required to keep the newest edge pinned.
 * - `{ mode: 'anchor', key, offset }` — item `key`'s top plus `offset` sits at
 *   the viewport top. Identity-based: growth or arrival anywhere else cannot
 *   move it, because nothing about the position names a pixel sum.
 *
 * Paint derives pixels from the position by walking only the rendered window:
 * tail walks backward from the last item until the viewport is filled (spare
 * space stays ABOVE short histories); anchor paints from the anchor down
 * until the viewport is full. Extent is output only.
 *
 * What this module deliberately does NOT contain: any starts/total walk, any
 * top/offset arithmetic over the history, any scrollTop correction or
 * input-deferral machinery. The old scalar model needed WHETHER/WHEN guards
 * because arrival and measurement wrote pixels; here they write nothing —
 * arrival in anchor mode holds by identity, measurement only re-derives the
 * same paint, and the only scrollTop writes are the gesture-neutral sensor
 * recenter and the user-initiated collapse landing.
 */

/**
 * True while the reader's own input owns the scroller. Kept for the outer
 * panel's input plumbing, which still tracks finger-driven scrolls and
 * pointer holds; the list itself writes no scrollTop that would need
 * deferring (recenter is gesture-neutral, collapse is deliberate).
 */
export function isReaderInputInFlight({
  touchScrollActive,
  explicitScrollInput,
  pointerHeldInPanel,
} = {}) {
  return touchScrollActive === true
    || explicitScrollInput === true
    || pointerHeldInPanel === true
}

export function nextEarlierChatHistoryWindow(current, initial, maximum = 500) {
  const floor = Math.max(1, Number(initial) || 1)
  const size = Math.max(floor, Number(current) || floor)
  return Math.min(maximum, size * 2)
}

// Index-based prefetch trigger: the anchor's row index replaces the old
// pixel distance from the top. When the reader is within one page of rows
// from the oldest loaded row, the next older page may be needed. Counts,
// never sums: row heights vary too much for a count to name a viewport,
// and the cost of asking early is only an earlier request.
export function shouldPrefetchEarlierChatHistory({ anchorIndex, window }) {
  return Number.isInteger(anchorIndex)
    && anchorIndex >= 0
    && Number.isFinite(window)
    && window > 0
    && anchorIndex <= window
}

/**
 * Scroll restoration across reload.
 *
 * The persisted state is the live position itself: tail, or the anchor key
 * plus the within-item offset. Records written by the scalar model carry
 * the same anchor shape (topmost item + offset into it), so they restore
 * directly with no pixel walk. The filter key rides along so a filter
 * change never restores a stale position from a different conversation.
 */
export const CHAT_SCROLL_STORE_VERSION = 1

export function chatScrollStoreKey(panelId) {
  return `tlda:chat-scroll:v1:${String(panelId || '')}`
}

// One decision of a pending mount restore: the first population after a mount
// may precede the synced filter or the row the anchor names (shape sync and
// history land after first paint), so a restore that refuses once must WAIT,
// not fall to the tail. Re-evaluated on every population until it restores or
// is abandoned. `atTail` is whether the reader is still where the mount put
// them; `hasKey` answers membership against the CURRENT item set.
//   restore: jump now ({action:'restore', anchorKey, anchorOffset}).
//   hold:    stay at the tail and retry next population.
//   abandon: normal list behaviour from here (genuine change, reader moved on,
//            or a record that can never resolve).
export function decideScrollRestore({ saved, resetKey, atTail, hasKey }) {
  if (!saved || typeof saved !== 'object') return { action: 'abandon' }
  if (saved.v !== CHAT_SCROLL_STORE_VERSION) return { action: 'abandon' }
  if (saved.tail === true) return { action: 'abandon' }
  if (!atTail) return { action: 'abandon' }
  if (typeof saved.filterKey !== 'string' || !saved.filterKey) return { action: 'abandon' }
  if (saved.filterKey !== resetKey) {
    // A filter that is still empty is mount settling, not a change: the shape
    // sync has not delivered the panel's filter yet. Any other mismatch is a
    // genuine filter change and restores nothing.
    if (resetKey === '[]' || resetKey === '' || resetKey == null) return { action: 'hold' }
    return { action: 'abandon' }
  }
  if (typeof saved.anchorKey !== 'string' || !saved.anchorKey) return { action: 'abandon' }
  if (!Number.isFinite(saved.anchorOffset) || saved.anchorOffset < 0) return { action: 'abandon' }
  // A missing key is either a population that has not arrived yet (history or
  // a derived row lands in a later pass) or an anchor beyond the loaded
  // window. Both hold: the first resolves, the second degrades to the tail,
  // which is the behaviour to this point.
  if (typeof hasKey !== 'function' || !hasKey(saved.anchorKey)) return { action: 'hold' }
  return { action: 'restore', anchorKey: saved.anchorKey, anchorOffset: saved.anchorOffset }
}

export function readChatScrollState(storage, key) {
  try {
    const raw = storage?.getItem?.(key)
    if (typeof raw !== 'string' || !raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function writeChatScrollState(storage, key, state) {
  try {
    storage?.setItem?.(key, JSON.stringify(state))
    return true
  } catch {
    return false
  }
}

// Where a collapse lands the reader, or null for "do not move".
//
// The floating collapse control sits at the gaze point by construction
// (viewport middle, clamped to the card), so after the card shrinks the
// collapsed remnant's top goes where the control was: the reader's eyes
// stay still and some part of the acted-on card is on screen. Skip,
// 2026-09-27: "when you hit collapse... you should wind up with the card
// on your screen." Measured before this existed: collapsing a 479px card
// from a control at viewport y=81 left scrollTop unchanged and the 73px
// remnant spanning -346 to -273 -- entirely off-screen above.
//
// Null when the remnant is already fully visible: no gratuitous motion on
// small cards. All rect inputs are viewport-relative (top - scroller.top).
//
// Unchanged by the bottom-anchor experiment: the landing writes a sensor
// delta, and sensor deltas move content 1:1 under the gesture path in both
// models, so the same write lands the same way.
export function collapseLandingScrollTop({
  remnantTop,
  remnantBottom,
  viewportHeight,
  controlViewportY,
  scrollTop,
  maxScrollTop,
}) {
  if (remnantTop >= 0 && remnantBottom <= viewportHeight) return null
  const delta = remnantTop - controlViewportY
  return Math.min(Math.max(scrollTop + delta, 0), maxScrollTop)
}
