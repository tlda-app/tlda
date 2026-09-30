import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const tsx = readFileSync(join(ROOT, 'src/panels/TocTab.tsx'), 'utf8')
const css = readFileSync(join(ROOT, 'src/DocumentPanel.css'), 'utf8')

const start = tsx.indexOf('function renderCenterButton')
const end = tsx.indexOf('function renderRowTiming')
assert.ok(start !== -1 && end !== -1 && end > start, 'expected renderCenterButton ahead of renderRowTiming')
const block = tsx.slice(start, end)

// The pill renders above the bullet by default. Near the top of the ToC
// scrollport there is no room above — measured 2026-09-30, the pill's top
// edge sat 10px above `.doc-panel-content`'s top edge and `overflow-y: auto`
// clipped all but a sliver. The hover handler measures the room and flips
// the pill below the bullet by toggling this class.
test('the hover handler measures room and flips the pill class', () => {
  assert.ok(block.includes('toc-pill-below'), 'expected the flip class in renderCenterButton')
  assert.ok(block.includes('.doc-panel-content'), 'expected the flip to measure against the scrollport')
  assert.ok(block.includes('getBoundingClientRect'), 'expected the flip to measure live rects')
})

test('both custom-tooltip elements wire the flip handler', () => {
  const handlers = block.match(/onMouseEnter=/g) ?? []
  assert.equal(handlers.length, 2, `expected the flip on both elements, found ${handlers.length}`)
})

// The below-variant must beat BOTH duplicated above-rules (specificity, not
// order — one more class than either), and pin the pill under the bullet.
test('the below-variant rule renders under the bullet', () => {
  const rule = css.match(/\.toc-row-center\[data-why\]\.toc-pill-below:hover::after[^{]*\{[^}]*\}/s)
  assert.ok(rule, 'expected a .toc-pill-below override rule')
  assert.match(rule[0], /top:\s*calc\(100% \+ 4px\)/)
  assert.match(rule[0], /bottom:\s*auto/)
  assert.ok(
    css.includes('.toc-row-error[data-why].toc-pill-below:hover::after'),
    'expected the below-variant to cover the error glyph',
  )
})
