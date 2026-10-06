import assert from 'node:assert/strict'
import test from 'node:test'

import { deckLayout } from '../src/loaders/deckLayout'

const slide = (index: number, measuredHeight?: number) => ({
  index, indexh: index, indexv: 0, ...(measuredHeight === undefined ? {} : { measuredHeight }),
})

test('Decks without measurements keep authored geometry exactly', () => {
  const layout = deckLayout([slide(0), slide(1), slide(2)], { width: 1290, height: 1000 })
  assert.deepEqual(
    layout.rects.map(rect => [rect.x, rect.y, rect.width, rect.height]),
    [[0, 0, 1290, 1000], [1935, 0, 1290, 1000], [3870, 0, 1290, 1000]],
  )
  assert.equal(layout.stripWidth, 5160)
  assert.equal(layout.stripHeight, 1000)
})

test('An overflowing slide grows its own box; fitting slides are untouched', () => {
  const layout = deckLayout([slide(0), slide(1, 2000), slide(2, 1435)], { width: 1290, height: 1000 })
  assert.deepEqual(
    layout.rects.map(rect => [rect.x, rect.y, rect.width, rect.height]),
    [[0, 0, 1290, 1000], [1935, 0, 1290, 2000], [3870, 0, 1290, 1435]],
  )
  // The strip spans every slide: same width, tallest height.
  assert.equal(layout.stripWidth, 5160)
  assert.equal(layout.stripHeight, 2000)
})

test('Measured heights never shrink a slide below authored size', () => {
  for (const measuredHeight of [400, 0, -50, Number.NaN, Number.POSITIVE_INFINITY]) {
    const layout = deckLayout([slide(0, measuredHeight)], { width: 1290, height: 1000 })
    assert.equal(layout.rects[0].height, 1000, `measured ${String(measuredHeight)}`)
  }
})

test('Vertical stacks accumulate variable heights without overlapping', () => {
  const layout = deckLayout([slide(0), slide(1, 2000)], {
    width: 1290, height: 1000, mode: 'vertical',
  })
  assert.deepEqual(
    layout.rects.map(rect => [rect.x, rect.y, rect.width, rect.height]),
    [[0, 0, 1290, 1000], [0, 1500, 1290, 2000]],
  )
  assert.equal(layout.stripWidth, 1290)
  assert.equal(layout.stripHeight, 3500)
})
