import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const tsx = readFileSync(join(ROOT, 'src/panels/TocTab.tsx'), 'utf8')
const css = readFileSync(join(ROOT, 'src/DocumentPanel.css'), 'utf8')

// The bullet button and the error glyph it can sit beside: the only ToC
// elements with the panel-drawn `data-why` tooltip. Slice the whole function
// so a `title` re-added to either element fails, wherever in the block it lands.
const start = tsx.indexOf('function renderCenterButton')
const end = tsx.indexOf('function renderRowTiming')
assert.ok(start !== -1 && end !== -1 && end > start, 'expected renderCenterButton ahead of renderRowTiming')
const block = tsx.slice(start, end)

// Skip live, 2026-09-30: hovering a marked ToC row showed TWO tooltips saying
// the same thing — the immediate panel-drawn pill plus the delayed native one.
// A `title` on either element is the native duplicate: exactly one tooltip
// mechanism per element, and it is the immediate one.
test('no native title on the custom-tooltip elements', () => {
  assert.ok(!block.includes('title='), 'renderCenterButton carries a title= alongside data-why: two tooltips')
})

test('the custom tooltip mechanism is retained', () => {
  assert.ok(block.includes('data-why='), 'expected the data-why tooltip to survive the fix')
  assert.ok(
    css.includes('.toc-row-center[data-why]:hover::after') && css.includes('content: attr(data-why)'),
    'expected the data-why :hover::after rule in DocumentPanel.css',
  )
})

test('accessible names are retained', () => {
  const labels = block.match(/aria-label=/g) ?? []
  assert.equal(labels.length, 2, `expected aria-label on both elements, found ${labels.length}`)
})

// The title used to carry the action hint ("click to centre this heading") the
// bare reason lacks. Removing the title must move that sentence into the
// surviving tooltip, not drop it.
test('the surviving tooltip keeps the action hint', () => {
  assert.ok(
    block.includes('click to centre this heading'),
    'expected the centre hint to survive somewhere in renderCenterButton',
  )
})
