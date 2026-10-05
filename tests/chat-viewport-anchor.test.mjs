import assert from 'node:assert/strict'
import test from 'node:test'

import {
  collapseLandingScrollTop,
  isReaderInputInFlight,
  nextEarlierChatHistoryWindow,
  shouldPrefetchEarlierChatHistory,
} from '../src/shapes/chatViewportAnchor.mjs'

test('earlier history prefetch starts within one window of rows from the top', () => {
  assert.equal(shouldPrefetchEarlierChatHistory({ anchorIndex: 101, window: 100 }), false)
  assert.equal(shouldPrefetchEarlierChatHistory({ anchorIndex: 100, window: 100 }), true)
  assert.equal(shouldPrefetchEarlierChatHistory({ anchorIndex: 0, window: 100 }), true)
})

test('earlier history prefetch needs a valid index and window', () => {
  assert.equal(shouldPrefetchEarlierChatHistory({ anchorIndex: -1, window: 100 }), false)
  assert.equal(shouldPrefetchEarlierChatHistory({ anchorIndex: 1.5, window: 100 }), false)
  assert.equal(shouldPrefetchEarlierChatHistory({ anchorIndex: 0, window: 0 }), false)
  assert.equal(shouldPrefetchEarlierChatHistory({ anchorIndex: Number.NaN, window: 100 }), false)
})

test('earlier history page guesses double up to the server paging limit', () => {
  assert.equal(nextEarlierChatHistoryWindow(100, 100), 200)
  assert.equal(nextEarlierChatHistoryWindow(200, 100), 400)
  assert.equal(nextEarlierChatHistoryWindow(400, 100), 500)
})

test('input in flight covers the glide, not only a pointer that is down', () => {
  // An iOS momentum glide runs with the finger already lifted. Keying the guard
  // on pointers-down alone deferred once against 211 corrections in Skip's
  // session, which is what `8543d9048` shipped.
  assert.equal(isReaderInputInFlight({ touchScrollActive: true, pointerHeldInPanel: false }), true)
  assert.equal(isReaderInputInFlight({ explicitScrollInput: true }), true)
  assert.equal(isReaderInputInFlight({ pointerHeldInPanel: true }), true)
  assert.equal(isReaderInputInFlight({}), false)
  assert.equal(isReaderInputInFlight(), false)
})

test('a collapse that leaves the remnant fully visible does not move', () => {
  assert.equal(collapseLandingScrollTop({
    remnantTop: 10, remnantBottom: 83, viewportHeight: 390,
    controlViewportY: 81, scrollTop: 9999470, maxScrollTop: 9999900,
  }), null)
})

test('a collapse from deep scroll lands the remnant top at the control', () => {
  // Measured 2026-09-27: 479px card, control parked at viewport y=81,
  // remnant spanning -346 to -273 after the shrink. The landing scrolls
  // up by 427 so the remnant top sits where the control was.
  assert.equal(collapseLandingScrollTop({
    remnantTop: -346, remnantBottom: -273, viewportHeight: 390,
    controlViewportY: 81, scrollTop: 9999470, maxScrollTop: 9999900,
  }), 9999470 - 427)
})

test('a remnant below the viewport scrolls down to the control', () => {
  assert.equal(collapseLandingScrollTop({
    remnantTop: 420, remnantBottom: 493, viewportHeight: 390,
    controlViewportY: 195, scrollTop: 1000, maxScrollTop: 5000,
  }), 1000 + 225)
})

test('the landing clamps to the scroll range', () => {
  assert.equal(collapseLandingScrollTop({
    remnantTop: -346, remnantBottom: -273, viewportHeight: 390,
    controlViewportY: 81, scrollTop: 200, maxScrollTop: 5000,
  }), 0)
  assert.equal(collapseLandingScrollTop({
    remnantTop: 420, remnantBottom: 493, viewportHeight: 390,
    controlViewportY: 195, scrollTop: 4900, maxScrollTop: 5000,
  }), 5000)
})

test('a remnant taller than the viewport still lands its top at the control', () => {
  assert.equal(collapseLandingScrollTop({
    remnantTop: -100, remnantBottom: 500, viewportHeight: 390,
    controlViewportY: 195, scrollTop: 2000, maxScrollTop: 9000,
  }), 2000 - 295)
})
