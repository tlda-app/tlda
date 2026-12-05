import test from 'node:test'
import assert from 'node:assert/strict'
import { decideGestureFollowIntent } from '../src/shapes/chatGestureFollowIntent.mjs'

// Production radii: wide arrival 40px + 4px bottom padding, tight departure
// 1px + 4px padding. Bottoms are signed distances above the tail.
const TAIL_EPS = 44
const DEPART_EPS = 5

const base = { tailEps: TAIL_EPS, departEps: DEPART_EPS, following: false, settleArmed: false }

test('downward gesture into the region re-engages', () => {
  assert.equal(
    decideGestureFollowIntent({ ...base, newBottom: 30, prevBottom: 200, gestureDown: true, gestureUp: false }),
    'engage',
  )
})

test('downward gesture stopping outside the region stays off', () => {
  assert.equal(
    decideGestureFollowIntent({ ...base, newBottom: 200, prevBottom: 400, gestureDown: true, gestureUp: false }),
    'none',
  )
})

test('downward no-op pressed against the edge re-engages', () => {
  // The clamp absorbs the whole gesture (model unmoved) while his hand keeps
  // pushing down. Displacement is zero but the hand is bottom-bound.
  assert.equal(
    decideGestureFollowIntent({ ...base, newBottom: 0, prevBottom: 0, gestureDown: true, gestureUp: false }),
    'engage',
  )
})

test('downward gesture corrected up to the edge re-engages', () => {
  // Overshoot clampback: model was past the tail, the gesture lands it back
  // on the edge. Model displacement reads upward; the hand moved down.
  assert.equal(
    decideGestureFollowIntent({ ...base, newBottom: 0, prevBottom: -30, gestureDown: true, gestureUp: false }),
    'engage',
  )
})

test('downward gesture masked by tail growth re-engages', () => {
  // The tail grew faster than the gesture advanced, so model displacement
  // reads as retreating even though his hand pushed down inside the region.
  assert.equal(
    decideGestureFollowIntent({ ...base, newBottom: 30, prevBottom: 10, gestureDown: true, gestureUp: false }),
    'engage',
  )
})

test('upward gesture past the tight radius while following arms departure', () => {
  assert.equal(
    decideGestureFollowIntent({
      ...base,
      following: true,
      newBottom: 60,
      prevBottom: 40,
      gestureDown: false,
      gestureUp: true,
    }),
    'arm-departure',
  )
})

test('downward gesture with growth while following does not arm departure', () => {
  // Same retreating displacement as a departure, but his hand pushed down:
  // churn must not flip intent against the hand.
  assert.equal(
    decideGestureFollowIntent({
      ...base,
      following: true,
      newBottom: 100,
      prevBottom: 60,
      gestureDown: true,
      gestureUp: false,
    }),
    'none',
  )
})

test('upward gesture while already off follow does nothing', () => {
  assert.equal(
    decideGestureFollowIntent({ ...base, newBottom: 300, prevBottom: 200, gestureDown: false, gestureUp: true }),
    'none',
  )
})

test('upward gesture while the settle is armed does nothing', () => {
  assert.equal(
    decideGestureFollowIntent({
      ...base,
      following: true,
      settleArmed: true,
      newBottom: 60,
      prevBottom: 40,
      gestureDown: false,
      gestureUp: true,
    }),
    'none',
  )
})

test('motionless sample without gesture direction stays put', () => {
  // Equal bottoms with no hand on the wheel: dwelling, not arriving.
  assert.equal(
    decideGestureFollowIntent({ ...base, newBottom: 30, prevBottom: 30, gestureDown: false, gestureUp: false }),
    'none',
  )
})

test('downward gesture riding a shrink past the edge re-engages', () => {
  // Tail shrank under the glide; both samples past the bottom, still moving
  // down-list. Past the bottom is still the bottom.
  assert.equal(
    decideGestureFollowIntent({ ...base, newBottom: -50, prevBottom: -20, gestureDown: true, gestureUp: false }),
    'engage',
  )
})

test('a horizontal-dominant wheel never arms a departure; the same upward move from a vertical wheel does', () => {
  const sample = { ...base, following: true, newBottom: 40, prevBottom: 0, gestureDown: false, gestureUp: true }
  assert.equal(decideGestureFollowIntent({ ...sample, horizontalPan: true }), 'none')
  assert.equal(decideGestureFollowIntent(sample), 'arm-departure')
})
