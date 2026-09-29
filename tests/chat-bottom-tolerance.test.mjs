// Two radii for the anchored list's bottom, because one radius failed both
// ways. 9/28: at 1px for everything, follow flipped off on 29-40px
// excursions during a live exchange — the go-to-bottom button appeared while
// the last message was fully visible, arrivals stranded until Skip nudged
// back to within 5px. 9/29: at 40px for everything, a deliberate 30px scroll
// up still read as "at the bottom" and the next arrival yanked him back —
// "someone made the snapping to bottom radius bigger."
//
// So leaving follow is tight and direction-driven (any deliberate upward
// scroll past 1px is a departure), while the cosmetic cases — the
// go-to-bottom button, the goToTail settle, the persisted tail record — keep
// the wide radius. Skip, 9/29: direction of motion decides, not distance.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ANCHORED_BOTTOM_TOLERANCE_PX,
  ANCHORED_FOLLOW_OFF_TOLERANCE_PX,
  isAnchoredAtBottom,
  isAnchoredDeparted,
} from '../src/shapes/anchoredBottomEps.mjs'

const PADDING_BOTTOM = 4 // .fleet-chat-log-anchored carries padding: 4px 0

test('a deliberate 30px scroll up reads as departed for follow', () => {
  assert.equal(isAnchoredDeparted(1000, 1030, PADDING_BOTTOM), true)
})

test('a genuine departure (300px up) reads as departed for follow', () => {
  assert.equal(isAnchoredDeparted(1000, 1300, PADDING_BOTTOM), true)
})

test('sitting 3px up is not a departure (noise floor)', () => {
  assert.equal(isAnchoredDeparted(1000, 1003, PADDING_BOTTOM), false)
})

test('overshooting past the bottom is not a departure', () => {
  assert.equal(isAnchoredDeparted(1050, 1029, PADDING_BOTTOM), false)
})

test('the follow radius stays tight: one line up must exceed it', () => {
  assert.ok(
    ANCHORED_FOLLOW_OFF_TOLERANCE_PX + PADDING_BOTTOM < 29,
    `follow radius ${ANCHORED_FOLLOW_OFF_TOLERANCE_PX}px + ${PADDING_BOTTOM}px padding must stay under one text line (29px)`,
  )
})

test('a one-line glance up (29px) still reads at-bottom for the button', () => {
  assert.equal(isAnchoredAtBottom(1000, 1029, PADDING_BOTTOM), true)
})

test('a 40px glance — Skip\'s largest sub-line excursion — reads at-bottom for the button', () => {
  assert.equal(isAnchoredAtBottom(1000, 1040, PADDING_BOTTOM), true)
})

test('a genuine departure (300px up) reads off-bottom for the button', () => {
  assert.equal(isAnchoredAtBottom(1000, 1300, PADDING_BOTTOM), false)
})

test('past the bottom is still the bottom for the button (overscroll reconciliation)', () => {
  assert.equal(isAnchoredAtBottom(1050, 1029, PADDING_BOTTOM), true)
})

test('button tolerance covers a wheel notch above padding', () => {
  assert.ok(
    ANCHORED_BOTTOM_TOLERANCE_PX >= 20,
    `tolerance ${ANCHORED_BOTTOM_TOLERANCE_PX}px is below one wheel notch (20-45px)`,
  )
})
