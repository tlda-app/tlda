import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deckPageInfo } from '../server/lib/slides-parser.mjs'
import { decodeHtmlEntities, extractHtmlToc } from '../server/lib/html-toc-extractor.mjs'

// The slide markup is what Quarto wrote for nsw-identification-nov03 on
// testing (2026-11-14): `Survey vs. Experiment` reaches the HTML as
// `vs.&nbsp;Experiment`, and page-info.json carried that text verbatim.
const DECK = `<!DOCTYPE html><html><body>
<div class="reveal"><div class="slides">
<section id="title-slide" class="quarto-title-block center">
  <h1 class="title">Identification &amp; Randomization</h1>
</section>
<section id="survey-vs.-experiment" class="slide level2">
<h2 data-source-line="49" data-source-end-line="49">Survey vs.&nbsp;Experiment</h2>
</section>
<section id="dashes" class="slide level2">
<h2 data-source-line="60" data-source-end-line="60">Before &mdash; After &#8212; Still &#x2019;s &amp;nbsp;</h2>
</section>
</div></div>
</body></html>`

const EXPECTED = [
  'Identification & Randomization',
  'Survey vs. Experiment',
  'Before — After — Still ’s &nbsp;',
]

test('page-info slide titles are text, not HTML entities', () => {
  const info = deckPageInfo(DECK, 'decks/deck.html')
  assert.deepEqual(info.slides.map(slide => slide.title), EXPECTED)
  assert.equal(info.title, EXPECTED[0])
})

test('ToC slide rows are text, not HTML entities', () => {
  const dir = mkdtempSync(join(tmpdir(), 'toc-slide-title-entities-'))
  try {
    writeFileSync(join(dir, 'deck.html'), DECK)
    writeFileSync(join(dir, 'page-info.json'), JSON.stringify([{ file: 'deck.html', title: 'Identification & Randomization' }]))
    const log = console.log
    console.log = () => {}
    let toc
    try { toc = extractHtmlToc(dir) } finally { console.log = log }
    assert.deepEqual(toc.map(row => row.title), EXPECTED)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decoding is one pass: an escaped entity stays literal, an unknown one stays as written', () => {
  assert.equal(decodeHtmlEntities('&amp;mdash; &amp;amp; &frobnicate; &#xZZ;'), '&mdash; &amp; &frobnicate; &#xZZ;')
})
