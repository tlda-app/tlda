import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DECK_FRAME_OUTSET,
  deckLayout,
  documentForFit,
  fitZoomForBox,
  slideCamera,
  withMeasuredHeights,
} from '../src/loaders/deckLayout'
import type { SvgDocument } from '../src/loaders/types'

// Slide 16 of chapter-normal-approximation-slides, the failing case: 1290x1000
// authored, 1435 measured, in his tab's 1200x834 viewport.
const VIEWPORT = { width: 1200, height: 834 }
const AUTHORED = { width: 1290, height: 1000 }
const GROWN = { width: 1290, height: 1435 }

test('withMeasuredHeights carries bridge content heights into layout input', () => {
  const slides = withMeasuredHeights([
    { index: 0, indexh: 0, indexv: 0, contentHeight: 1435 },
    { index: 1, indexh: 1, indexv: 0 },
    { index: 2, indexh: 2, indexv: 0, contentHeight: 'tall' as unknown as number },
  ])
  assert.equal(slides[0].measuredHeight, 1435)
  assert.equal('measuredHeight' in slides[1], false)
  assert.equal('measuredHeight' in slides[2], false)
  assert.deepEqual(
    slides.map(s => [s.index, s.indexh, s.indexv]),
    [[0, 0, 0], [1, 1, 0], [2, 2, 0]],
  )
})

test('fitZoomForBox fits grown boxes lower and authored boxes as before', () => {
  const pad = DECK_FRAME_OUTSET
  const authored = fitZoomForBox(VIEWPORT, AUTHORED, pad)
  const grown = fitZoomForBox(VIEWPORT, GROWN, pad)
  // Height binds both: 834 / (1000 + 2*12) and 834 / (1435 + 2*12).
  assert.ok(Math.abs(authored - 834 / 1024) < 1e-9, `authored z=${authored}`)
  assert.ok(Math.abs(grown - 834 / 1459) < 1e-9, `grown z=${grown}`)
  assert.ok(grown < authored, 'the tall slide zooms out to fit')
})

test('slideCamera zooms a grown slide exactly as its authored box and puts its top at the top', () => {
  const pad = DECK_FRAME_OUTSET
  const at = { x: 1935, y: 0 }
  const fitting = slideCamera(VIEWPORT, { ...at, ...AUTHORED }, AUTHORED.height, pad)
  const grown = slideCamera(VIEWPORT, { ...at, ...GROWN }, AUTHORED.height, pad)
  assert.equal(grown.z, fitting.z, 'more content does not zoom the slide out')
  assert.ok(Math.abs(fitting.z - 834 / 1024) < 1e-9, `z=${fitting.z}`)
  assert.equal(grown.x, fitting.x)
  assert.equal(grown.y, -at.y + pad, 'the grown slide starts at the top of the view, its frame inside it')
  // Below the view is canvas to scroll to, not a cut: nothing about the box shrank.
  assert.ok((GROWN.height + grown.y) * grown.z > VIEWPORT.height)
})

test('slideCamera centres a fitting slide as before, and fits the box when there is no authored height', () => {
  const pad = DECK_FRAME_OUTSET
  const box = { x: 0, y: 0, ...AUTHORED }
  const z = fitZoomForBox(VIEWPORT, AUTHORED, pad)
  assert.deepEqual(slideCamera(VIEWPORT, box, AUTHORED.height, pad), {
    x: (VIEWPORT.width / z - AUTHORED.width) / 2,
    y: (VIEWPORT.height / z - AUTHORED.height) / 2,
    z,
  })
  const strip = { x: 0, y: 0, width: 5000, height: 1435 }
  assert.equal(slideCamera(VIEWPORT, strip, undefined, 0).z, fitZoomForBox(VIEWPORT, strip, 0))
})

test('deckLayout carries the authored slide height its grown rects exceed', () => {
  const layout = deckLayout([
    { index: 0, indexh: 0, indexv: 0 },
    { index: 1, indexh: 1, indexv: 0, measuredHeight: 1435 },
  ], AUTHORED)
  assert.equal(layout.slideHeight, 1000)
  assert.deepEqual(layout.rects.map(r => r.height), [1000, 1435])
})

test('fitZoomForBox never exceeds 1 and lets width bind', () => {
  assert.equal(fitZoomForBox({ width: 4000, height: 3000 }, AUTHORED, DECK_FRAME_OUTSET), 1)
  const narrow = fitZoomForBox({ width: 500, height: 2000 }, AUTHORED, DECK_FRAME_OUTSET)
  assert.ok(Math.abs(narrow - 500 / 1314) < 1e-9, `narrow z=${narrow}`)
})

function authoredDocument(): SvgDocument {
  return {
    name: 'deck',
    pages: [],
    deckLayout: {
      rects: [
        { index: 0, indexh: 0, indexv: 0, x: 0, y: 0, width: 1290, height: 1000 },
        { index: 1, indexh: 1, indexv: 0, x: 1935, y: 0, width: 1290, height: 1000 },
      ],
      stripWidth: 3225,
      stripHeight: 1000,
    },
  } as unknown as SvgDocument
}

test('documentForFit returns the authored document until the deck reports', () => {
  const document = authoredDocument()
  assert.equal(documentForFit(document, null), document)
  const { deckLayout, ...rest } = document
  assert.equal(
    documentForFit(rest as unknown as SvgDocument, [
      { index: 0, indexh: 0, indexv: 0, x: 0, y: 0, width: 1290, height: 1435 },
    ]),
    rest,
    'a document with no deck layout passes through',
  )
  void deckLayout
})

// This used to return the authored document whenever the lengths differed,
// and that silent fallback is what broke nsw-identification-nov03 on
// 2026-11-05: the build parsed 31 slides where the deck built 32 pages, so
// the camera fitted authored heights against boxes the deck had laid out a
// page further right, and every tall slide was cut off. The deck's list is
// the one that says where the slides are, so a shorter or longer reported
// list is taken, not absorbed; the navigator reports the disagreement.
test('documentForFit takes the deck list even when it is shorter than the parsed one', () => {
  const document = authoredDocument()
  const reportedShort = [
    { index: 0, indexh: 0, indexv: 0, x: 0, y: 0, width: 1290, height: 1435 },
  ]
  const fitted = documentForFit(document, reportedShort)
  assert.notEqual(fitted, document, 'the length difference is not a reason to fall back')
  assert.equal(fitted.deckLayout?.rects, reportedShort)
  assert.equal(fitted.deckLayout?.rects.length, 1)
  assert.equal(document.deckLayout?.rects.length, 2, 'authored document unmodified')
})

test('documentForFit takes the deck list when it is longer than the parsed one', () => {
  const document = authoredDocument()
  const reportedLong = [
    { index: 0, indexh: 0, indexv: 0, x: 0, y: 0, width: 1290, height: 1000 },
    { index: 1, indexh: 1, indexv: 0, x: 1935, y: 0, width: 1290, height: 1000 },
    { index: 2, indexh: 2, indexv: 0, x: 3870, y: 0, width: 1290, height: 1435 },
  ]
  const fitted = documentForFit(document, reportedLong)
  assert.equal(fitted.deckLayout?.rects.length, 3, 'the extra page is reachable')
  assert.equal(fitted.deckLayout?.rects[2].height, 1435)
})

test('documentForFit overrides rects once grown, nothing else', () => {
  const document = authoredDocument()
  const grown = [
    { index: 0, indexh: 0, indexv: 0, x: 0, y: 0, width: 1290, height: 1000 },
    { index: 1, indexh: 1, indexv: 0, x: 1935, y: 0, width: 1290, height: 1435 },
  ]
  const fitted = documentForFit(document, grown)
  assert.notEqual(fitted, document)
  assert.deepEqual(
    fitted.deckLayout?.rects.map(r => r.height),
    [1000, 1435],
  )
  assert.equal(fitted.pages, document.pages, 'pages untouched')
  assert.equal(fitted.deckLayout?.stripWidth, 3225, 'strip extent preserved')
  assert.deepEqual(
    document.deckLayout?.rects.map(r => r.height),
    [1000, 1000],
    'authored document unmodified',
  )
})
