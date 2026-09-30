import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { markForRow } from '../src/panels/tocRowState.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const css = readFileSync(join(ROOT, 'src/DocumentPanel.css'), 'utf8')

// The six lights a ToC row can wear (see TocRowLight in tocRowState.ts).
const LIGHTS = ['here-only', 'preview', 'published', 'green', 'yellow', 'red']

function colorOf(selector) {
  const match = css.match(new RegExp(`${selector}\\s*\\{\\s*color:\\s*([^;]+);`))
  assert.ok(match, `expected a color rule for ${selector}`)
  return match[1].trim()
}

// The deck chip shows exactly what the deck row's bullet shows, so its colours
// are the target's own tokens — not six similar-looking hexes. If someone
// retunes a target colour, this fails until the chip follows.
for (const light of LIGHTS) {
  test(`the deck chip's ${light} is the target's ${light}`, () => {
    assert.equal(colorOf(`\\.toc-deck-light--${light}`), colorOf(`\\.toc-row-center--${light}`))
  })
  // The full-opacity rule must beat the chip's own rest and hover opacities,
  // so its selectors chain the chip class. A bare `.toc-deck-light--*`
  // opacity rule loses and marked chips render muted.
  test(`the deck chip's ${light} opacity selector is qualified`, () => {
    assert.ok(css.includes(`.toc-deck-chip.toc-deck-light--${light}`), `expected a qualified opacity selector for ${light}`)
  })
  test(`the deck chip's ${light} is the target's ${light} in dark mode`, () => {
    assert.equal(
      colorOf(`html\\[data-theme="dark"\\] \\.toc-deck-light--${light}`),
      colorOf(`html\\[data-theme="dark"\\] \\.toc-row-center--${light}`),
    )
  })
}

const DECK_PAGE = 43
const DECK_SOURCE = 'decks/chapter-sampling-slides.qmd'
const deckMark = { stage: 'preview', error: null, why: 'on preview' }

function marksFrom(pages) {
  return {
    byPage: new Map(pages.filter(row => row.page != null).map(row => [row.page, row.mark])),
    bySource: new Map(pages.filter(row => row.source).map(row => [row.source, row.mark])),
  }
}

// The lookup the bullet and the deck chip share: by page where there is one,
// by source where there is not. Mirrors how TocTab builds its maps.
test('a deck row resolves by its page', () => {
  const marks = marksFrom([{ page: DECK_PAGE, source: DECK_SOURCE, mark: deckMark }])
  assert.equal(markForRow(marks, { page: DECK_PAGE }), deckMark)
})

test('an unbuilt deck row with no page resolves by its source', () => {
  const marks = marksFrom([{ page: null, source: DECK_SOURCE, mark: deckMark }])
  assert.equal(markForRow(marks, { page: null, source: DECK_SOURCE }), deckMark)
})

test('a row with no mark resolves to nothing — never to a default', () => {
  const marks = marksFrom([{ page: DECK_PAGE, source: DECK_SOURCE, mark: deckMark }])
  assert.equal(markForRow(marks, { page: 999 }), undefined)
  assert.equal(markForRow(marks, { page: null, source: 'decks/nothing.qmd' }), undefined)
  assert.equal(markForRow(marks, {}), undefined)
})

// The chip is a bare icon, not a badge: no box behind the glyph. Skip,
// 2026-09-30: "supposed to be styled like our other icons; minimal." If the
// bordered badge — or the native button gray it sat on — returns, this fails.
test('the deck chip carries no background or border', () => {
  const rule = css.match(/\.toc-deck-chip\s*\{[^}]*\}/s)
  assert.ok(rule, 'expected a .toc-deck-chip rule')
  assert.match(rule[0], /background:\s*none/)
  assert.match(rule[0], /border:\s*none/)
})

// The deck button wears the bare-chip class, so the rule above is the one
// that styles it — not the word badge the DECK button used to be.
test('the deck button wears the bare-chip class', () => {
  const tsx = readFileSync(join(ROOT, 'src/panels/TocTab.tsx'), 'utf8')
  assert.match(tsx, /toc-deck-chip/)
  assert.doesNotMatch(tsx, /toc-item-type toc-item-type--deck/)
})
