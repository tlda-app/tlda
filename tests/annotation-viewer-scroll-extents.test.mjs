import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { canvasClipPanCamera, documentColumnExtents } from '../src/canvas-clip-wheel.ts'

const viewer = readFileSync(new URL('../src/overlays/AnnotationViewer.tsx', import.meta.url), 'utf8')
const panel = readFileSync(new URL('../src/CanvasClipPanel.tsx', import.meta.url), 'utf8')

// Three stacked pages; a reference on page 2 opens on the 1035px window the
// viewer has always used for its opening framing.
const pages = [0, 1, 2].map(i => ({ x: 0, y: i * 1100, w: 800, h: 1035 }))
const opening = { x: 0, y: 1100 + 300 - 200, w: 800, h: 1035 }
const panelWidth = 650, canvasHeight = 450

function scroll(bounds, totalDy) {
  let camera = { x: -opening.x, y: -opening.y, z: 1 }
  for (let i = 0; i < Math.abs(totalDy) / 100; i++) {
    camera = canvasClipPanCamera(camera, 0, Math.sign(totalDy) * 100, bounds, panelWidth, canvasHeight)
  }
  return 0 - camera.y // top of the visible region, in page coordinates
}

test('a reference hover scrolls through its whole document and stops at its edges', () => {
  const extents = documentColumnExtents(pages, opening)
  assert.deepEqual(extents, { x: 0, y: 0, w: 800, h: 3235 })
  // Down three pages: reaches the bottom of the last page, not one page below the reference.
  assert.equal(scroll(extents, 5000), 3235 - canvasHeight)
  // Up past the top: stops at the top of page 1.
  assert.equal(scroll(extents, -5000), 0)
  // Counterfactual: the old opening-window clamp stops about one page down.
  assert.equal(scroll(opening, 5000), opening.y + opening.h - canvasHeight)
})

test('pages in other columns do not widen a document', () => {
  const other = { x: 5000, y: -9000, w: 800, h: 20000 }
  assert.deepEqual(documentColumnExtents([...pages, other], opening), { x: 0, y: 0, w: 800, h: 3235 })
  assert.deepEqual(documentColumnExtents([], opening), opening, 'no pages: the opening window')
})

test('the viewer passes document extents to every pan and wheel clamp, keeping its opening framing', () => {
  assert.match(viewer, /return documentColumnExtents\(pages, clipBounds\)/)
  assert.match(viewer, /panBounds=\{panBounds\}/)
  assert.match(viewer, /bounds=\{clipBounds\}/, 'opening framing stays on the reference window')
  assert.match(panel, /const panLimit = panBounds \?\? bounds/)
  assert.equal((panel.match(/Camera\(base, [^)]*?, panLimit,/g) || []).length, 3, 'pointer pan, wheel and iframe wheel all clamp to panLimit')
})
