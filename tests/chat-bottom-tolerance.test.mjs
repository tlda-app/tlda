// Bottom-following must survive a glance one line up.
//
// 9/28: Skip's live telemetry showed the anchored list flipping follow off
// on 29-40px excursions (about one line) during a live exchange — the go-to-
// bottom button appeared while the last message was fully visible, and
// arrivals stopped autoscrolling until he nudged back to within 5px.
// "doesn't always know where the bottom" / "bottom following is pretty shit".
//
// The tolerance must therefore cover one text line plus one trackpad glance,
// while still dropping follow on genuine departures (his 300-900px reads).
import test from 'node:test'
import assert from 'node:assert/strict'
import { ANCHORED_BOTTOM_TOLERANCE_PX, isAnchoredAtBottom } from '../src/shapes/anchoredBottomEps.mjs'

const PADDING_BOTTOM = 4 // .fleet-chat-log-anchored carries padding: 4px 0

test('a one-line glance up (29px) stays following', () => {
  assert.equal(isAnchoredAtBottom(1000, 1029, PADDING_BOTTOM), true)
})

test('a 40px glance — Skip\'s largest sub-line excursion — stays following', () => {
  assert.equal(isAnchoredAtBottom(1000, 1040, PADDING_BOTTOM), true)
})

test('a genuine departure (300px up) leaves follow', () => {
  assert.equal(isAnchoredAtBottom(1000, 1300, PADDING_BOTTOM), false)
})

test('past the bottom is still the bottom (overscroll reconciliation)', () => {
  assert.equal(isAnchoredAtBottom(1050, 1029, PADDING_BOTTOM), true)
})

test('tolerance covers a wheel notch above padding', () => {
  assert.ok(
    ANCHORED_BOTTOM_TOLERANCE_PX >= 20,
    `tolerance ${ANCHORED_BOTTOM_TOLERANCE_PX}px is below one wheel notch (20-45px)`,
  )
})
