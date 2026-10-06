import assert from 'node:assert/strict'
import test from 'node:test'

import { injectBridge } from './html-injector.mjs'

// The overlay paints the plot into the reported box, and the SVG centers
// itself there (default meet). Reporting the <figure> rect puts the caption
// zone inside the box, so the plot drops half the caption height over the
// caption text (measured: 15.5px into a 23px caption on the RV chapter).
// The old-style branch must report the <img> rect instead — the inline-SVG
// and Mermaid branches already report plot-only rects.

function oldStyleBranch(html) {
  const start = html.indexOf('// 1. Old-style')
  assert.notEqual(start, -1)
  const end = html.indexOf('// 2. Inline SVGs', start)
  assert.notEqual(end, -1)
  return html.slice(start, end)
}

test('old-style figures report the img box, not the figure box', () => {
  const html = injectBridge('<html><body><main></main></body></html>')
  const branch = oldStyleBranch(html)
  assert.ok(branch.includes('img.getBoundingClientRect()'), 'measures the img rect')
  assert.ok(!branch.includes('fig.getBoundingClientRect()'), 'never the figure rect')
})

test('old-style figure offsets come from the img', () => {
  const html = injectBridge('<html><body><main></main></body></html>')
  const branch = oldStyleBranch(html)
  assert.ok(branch.includes('getOffsetX(img)'), 'offsetX from img')
  assert.ok(branch.includes('getOffsetY(img)'), 'offsetY from img')
})

test('old-style figures still report their caption text', () => {
  // The box shrinks to the plot; the caption stays available for search and
  // assistive paths, sourced from the figure as before.
  const html = injectBridge('<html><body><main></main></body></html>')
  const branch = oldStyleBranch(html)
  assert.ok(branch.includes("fig.querySelector('figcaption')"), 'caption still sourced from figure')
})
