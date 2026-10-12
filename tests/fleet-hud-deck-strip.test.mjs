import assert from 'node:assert/strict'
import test from 'node:test'

import { isDocumentPageShape, spatialDeckStripInView } from '../src/shapes/document-pages.ts'
import { documentFlowAxis } from '../src/shapes/document-flow-axis.ts'
import { ANCHOR_RULES, resolveAnchorAfterFlowFlip, shouldTrackDeckTops } from '../src/overlays/fleet-hud-anchor-rule.ts'

// Fixtures are the live qtm285-book RV page records (2026-09-28), trimmed to
// the fields the picker reads: id, type, x/y, props.url, meta. Coordinates,
// markers and the stale-shape overlap are real, not invented.
const CHAPTER_URL = 'https://tlda-fly.cormorant-matrix.ts.net/docs/qtm285-book/app/book/chapters/chapter-random-variables-and-moments.html'
const STRIP_URL = 'https://tlda-fly.cormorant-matrix.ts.net/docs/qtm285-book/app/book/decks/chapter-random-variables-and-moments-slides.html?_tldaDeck=1&view=scroll'
const STALE_URL = 'https://tlda-fly.cormorant-matrix.ts.net/docs/qtm285-book/app/book/decks/chapter-random-variables-and-moments-slides.html?_tldaH=3&_tldaV=7&_tldaReload=1790235245557'
const PART_URL = 'https://tlda-fly.cormorant-matrix.ts.net/docs/qtm285-book/app/book/part2-two-sample.html'

const chapter = {
  id: 'shape:qtm285-book-page-15',
  type: 'html-page',
  x: 0, y: 0,
  props: { w: 800, h: 11808, url: CHAPTER_URL },
  meta: {},
}
const strip = {
  id: 'shape:qtm285-book-page-46',
  type: 'html-page',
  x: 90824, y: 0,
  props: { w: 69015, h: 1000, url: STRIP_URL },
  meta: { spatialWorldDocument: true, spatialWorldTitle: 'Random Variables and Moments — Slides', materializedFile: 'app/book/decks/chapter-random-variables-and-moments-slides.html' },
}
// One of the 60 stale per-slide shapes. It sits geometrically INSIDE the
// strip rect, so geometry alone cannot prefer the strip — the URL marker must.
const staleSlide = {
  id: 'shape:qtm285-book-page-46-slide-13',
  type: 'html-page',
  x: 115979, y: 0,
  props: { w: 1290, h: 1000, url: STALE_URL },
  meta: { spatialWorldDocument: true, spatialWorldTitle: 'Expectations', materializedFile: 'app/book/decks/chapter-random-variables-and-moments-slides.html' },
}
// The same strip before the deck bridge reports the extent: authored at
// single-slide size (this is the live room state, 2026-09-28). Flow must not
// wait for measurement.
const unmeasuredStrip = { ...strip, props: { ...strip.props, w: 1290 } }
// A spatial node that is not a deck (part page map node): no _tldaDeck marker.
const nonDeckSpatial = {
  id: 'shape:qtm285-book-page-30',
  type: 'html-page',
  x: 0, y: 0,
  props: { w: 800, h: 1000, url: PART_URL },
  meta: { spatialWorldDocument: true, spatialWorldTitle: 'Calibrating Interval Estimates using the Bootstrap — Slides', materializedFile: 'app/book/decks/chapter-bootstrap-slides.html' },
}

function mockEditor({ shapes, center, viewport }) {
  const bounds = new Map(shapes.map(s => [s.id, { x: s.x, y: s.y, w: s.props.w, h: s.props.h }]))
  return {
    getCurrentPageShapes: () => shapes,
    getShapePageBounds: (id) => bounds.get(id) ?? null,
    getViewportPageBounds: () => viewport ?? ({
      center: { x: center[0], y: center[1] },
      minX: center[0] - 750, maxX: center[0] + 750,
      minY: center[1] - 500, maxY: center[1] + 500,
    }),
  }
}

const RV_PAGE = [chapter, strip, staleSlide]

test('viewport center in the strip resolves the strip', () => {
  const editor = mockEditor({ shapes: RV_PAGE, center: [115979, 500] })
  const found = spatialDeckStripInView(editor)
  assert.ok(found, 'strip in view')
  assert.equal(found.shape.id, 'shape:qtm285-book-page-46')
  assert.deepEqual(found.bounds, { x: 90824, y: 0, w: 69015, h: 1000 })
})

test('the stale per-slide shapes never resolve, even centered', () => {
  // Slide 13's own center: inside the stale rect AND the strip. The marker
  // decides, so the strip still wins.
  const editor = mockEditor({ shapes: RV_PAGE, center: [115979 + 645, 500] })
  const found = spatialDeckStripInView(editor)
  assert.ok(found)
  assert.equal(found.shape.id, 'shape:qtm285-book-page-46')
  // And with the strip gone, stale shapes alone resolve nothing.
  const staleOnly = mockEditor({ shapes: [chapter, staleSlide], center: [115979 + 645, 500] })
  assert.equal(spatialDeckStripInView(staleOnly), null)
})

test('a spatial node without the deck marker never resolves', () => {
  const editor = mockEditor({ shapes: [nonDeckSpatial], center: [400, 500] })
  assert.equal(spatialDeckStripInView(editor), null)
})

test('viewport center on the chapter resolves nothing (chapter path untouched)', () => {
  const editor = mockEditor({ shapes: RV_PAGE, center: [400, 500] })
  assert.equal(spatialDeckStripInView(editor), null)
})

test('viewport center in the gap resolves nothing', () => {
  const editor = mockEditor({ shapes: RV_PAGE, center: [45000, 500] })
  assert.equal(spatialDeckStripInView(editor), null)
})

test('his 5:38 framing resolves: center in the void, strip at the frame edge', () => {
  // The acceptance framing, on the unmeasured strip as it sits live:
  // viewport x 83000..91500 (center 87250, in the void), overlapping the
  // 1290-wide strip at 90824..92114 by its right edge. Center containment
  // answers nothing here; overlap resolves.
  const viewport = { center: { x: 87250, y: 500 }, minX: 83000, maxX: 91500, minY: -2000, maxY: 2000 }
  const editor = mockEditor({ shapes: [chapter, unmeasuredStrip], viewport })
  const found = spatialDeckStripInView(editor)
  assert.ok(found, 'strip at the frame edge resolves')
  assert.equal(found.shape.id, 'shape:qtm285-book-page-46')
  assert.equal(documentFlowAxis(editor, () => ({ pageShapes: [found.shape] })), 'x')
})

test('a resolved strip flows horizontally under the existing single-box rule', () => {
  const editor = mockEditor({ shapes: RV_PAGE, center: [115979, 500] })
  const found = spatialDeckStripInView(editor)
  assert.ok(found)
  // documentFlowAxis with the single resolved shape: 69015 > 3 * 1000.
  const flow = documentFlowAxis(editor, () => ({ pageShapes: [found.shape] }))
  assert.equal(flow, 'x')
})

test('an unmeasured strip flows horizontally by declaration, not aspect', () => {
  const editor = mockEditor({ shapes: [chapter, unmeasuredStrip], center: [90824 + 645, 500] })
  const found = spatialDeckStripInView(editor)
  assert.ok(found)
  assert.equal(found.shape.id, 'shape:qtm285-book-page-46')
  // 1290 < 3 * 1000, so the aspect rule alone would read 'y'. The viewed
  // deck declares 'x'.
  const flow = documentFlowAxis(editor, () => ({ pageShapes: [found.shape] }))
  assert.equal(flow, 'x')
})

test('a standalone deck with tall overflow keeps horizontal HUD flow while reading later slides', () => {
  // Measured in the isolated Least Squares deck: overflow made the strip
  // shorter than the 3:1 aspect threshold. It has no book-only metadata.
  const standalone = { ...strip, x: 0, props: { ...strip.props, w: 24510, h: 8461 }, meta: {} }
  const history = { ...standalone, id: 'shape:col-2-shadow-27c2cb1-p1', y: 8581,
    meta: { managedKind: 'page-column' } }
  const editor = mockEditor({ shapes: [standalone, history], center: [18000, 500] })
  assert.equal(spatialDeckStripInView(editor)?.shape.id, standalone.id)
  assert.equal(documentFlowAxis(editor, () => ({ pageShapes: [standalone, history] })), 'x')
})

test('a standalone deck declares its flow before the bridge measures the strip', () => {
  const standalone = { ...unmeasuredStrip, x: 0, meta: {} }
  const editor = mockEditor({ shapes: [standalone], center: [645, 500] })
  assert.equal(documentFlowAxis(editor, () => ({ pageShapes: [standalone] })), 'x')
})

test('panning into the standalone deck HUD margin does not flip its flow axis', () => {
  const standalone = { ...strip, x: 0, props: { ...strip.props, w: 24510, h: 8461 }, meta: {} }
  const editor = mockEditor({ shapes: [standalone], center: [18000, -1200] })
  assert.equal(spatialDeckStripInView(editor), null)
  assert.equal(documentFlowAxis(editor, () => ({ pageShapes: [standalone] })), 'x')
})

test('the chapter alone still flows vertically', () => {
  const editor = mockEditor({ shapes: [chapter], center: [400, 500] })
  const flow = documentFlowAxis(editor, () => ({ pageShapes: [chapter] }))
  assert.equal(flow, 'y')
})

test('the strip stays excluded from classic document-page geometry', () => {
  // The e7320958d guard survives: the strip must not leak into the
  // whole-page bounds/flow path. View-following consults it directly instead.
  assert.equal(isDocumentPageShape(strip), false)
  assert.equal(isDocumentPageShape(staleSlide), false)
  assert.equal(isDocumentPageShape(chapter), true)
})

// --- flip resolution -------------------------------------------------------

test('a flip adopts the stored anchor written under the new axis', () => {
  const storedMeta = { panOffset: 10, cameraY: 20, rule: ANCHOR_RULES.x, axis: 'x' }
  const resolved = resolveAnchorAfterFlowFlip({
    storedMeta,
    flowAxis: 'x',
    defaultAnchor: { panOffset: 99, cameraY: 99 },
  })
  assert.deepEqual(resolved, { anchor: { panOffset: 10, cameraY: 20 }, adopted: true })
})

test('a flip re-derives the default when the stored anchor belongs to the old axis', () => {
  const storedMeta = { panOffset: 10, cameraY: 20, rule: ANCHOR_RULES.y, axis: 'y' }
  const resolved = resolveAnchorAfterFlowFlip({
    storedMeta,
    flowAxis: 'x',
    defaultAnchor: { panOffset: 99, cameraY: 99 },
  })
  assert.deepEqual(resolved, { anchor: { panOffset: 99, cameraY: 99 }, adopted: false })
})

test('pre-grab deck defaults track the tops; everything else dead-reckons', () => {
  // The only combination that re-derives per camera update: a derived
  // default on a deck. Papers keep working dead-reckoning, and anything he
  // positioned (saved, adopted, panned) is never re-derived.
  assert.equal(shouldTrackDeckTops(false, 'x'), true)
  assert.equal(shouldTrackDeckTops(true, 'x'), false)
  assert.equal(shouldTrackDeckTops(false, 'y'), false)
  assert.equal(shouldTrackDeckTops(true, 'y'), false)
})

test('a flip with no stored anchor and no default resolves nothing', () => {
  assert.equal(
    resolveAnchorAfterFlowFlip({ storedMeta: null, flowAxis: 'x', defaultAnchor: null }),
    null,
  )
  assert.deepEqual(
    resolveAnchorAfterFlowFlip({ storedMeta: null, flowAxis: 'y', defaultAnchor: { panOffset: 1, cameraY: 2 } }),
    { anchor: { panOffset: 1, cameraY: 2 }, adopted: false },
  )
})
