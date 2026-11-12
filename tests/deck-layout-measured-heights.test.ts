import assert from 'node:assert/strict'
import test from 'node:test'

import { DECK_FRAME_OUTSET, deckLayout, fitZoomForBox, slideCamera, withMeasuredHeights } from '../src/loaders/deckLayout'

const slide = (index: number, measuredHeight?: number, measuredWidth?: number) => ({
  index,
  indexh: index,
  indexv: 0,
  ...(measuredHeight === undefined ? {} : { measuredHeight }),
  ...(measuredWidth === undefined ? {} : { measuredWidth }),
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

test('Wide display-math slides widen stripWidth without widening slide rects, column stride, or camera zoom', () => {
  const mapped = withMeasuredHeights([
    { index: 0, indexh: 0, indexv: 0, contentHeight: 1000, contentWidth: 1290 },
    { index: 1, indexh: 1, indexv: 0, contentHeight: 1000, contentWidth: 1620 },
  ])
  assert.equal(mapped[1].measuredWidth, 1620)

  const vertical = deckLayout(mapped, { width: 1290, height: 1000, mode: 'vertical' })
  // Slide rects keep authored width so prose never reflows sideways and drawn
  // frames stay at 1290px; stripWidth widens so the iframe does not clip math.
  assert.deepEqual(
    vertical.rects.map(rect => [rect.x, rect.y, rect.width, rect.height]),
    [[0, 0, 1290, 1000], [0, 1500, 1290, 1000]],
  )
  assert.equal(vertical.stripWidth, 1620)

  const viewport = { width: 1200, height: 834 }
  const camNormal = slideCamera(viewport, vertical.rects[0], vertical.slideHeight, DECK_FRAME_OUTSET)
  const camWide = slideCamera(viewport, vertical.rects[1], vertical.slideHeight, DECK_FRAME_OUTSET)
  assert.equal(camWide.z, camNormal.z)
  assert.equal(camWide.z, fitZoomForBox(viewport, { width: 1290, height: 1000 }, DECK_FRAME_OUTSET))

  const horizontal = deckLayout([slide(0), slide(1, 1000, 1620), slide(2)], { width: 1290, height: 1000 })
  // Column stride is unchanged (0, 1935, 3870) and rect widths remain 1290.
  assert.deepEqual(
    horizontal.rects.map(rect => [rect.x, rect.y, rect.width, rect.height]),
    [[0, 0, 1290, 1000], [1935, 0, 1290, 1000], [3870, 0, 1290, 1000]],
  )
  assert.equal(horizontal.stripWidth, 5160)

  const horizontalLastWide = deckLayout([slide(0), slide(1), slide(2, 1000, 1620)], { width: 1290, height: 1000 })
  assert.equal(horizontalLastWide.stripWidth, 3870 + 1620)
})
