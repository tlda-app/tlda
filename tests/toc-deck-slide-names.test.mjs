import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractHtmlToc } from '../server/lib/html-toc-extractor.mjs'

// The markup below is the structure Quarto's revealjs format writes, as served
// for real course decks on testing (2026-11-14): the title block, a `#` section
// opening a vertical stack, `##` slides, an `###` inside `.columns` on a slide
// (ordinary-sampling-ii-nov17, "Estimation Target" / "Estimator"), and the
// end-of-document footnotes section.
const DECK = `<!DOCTYPE html><html><body>
<div class="reveal"><div class="slides">
<section id="title-slide" class="quarto-title-block center">
  <h1 class="title">The Math of Ordinary Sampling</h1>
</section>
<section>
<section id="conditioning-and-location" class="title-slide slide level1 center" data-source-line="12">
<h1>Conditioning and Location</h1>
</section>
<section id="our-estimator-and-target" class="slide level2" data-source-line="260">
<h2>Our Estimator and Target</h2>
<div class="columns">
<div class="column">
<h3 id="estimation-target" data-source-line="280" data-source-end-line="280">Estimation Target</h3>
<p>target</p>
</div>
<div class="column">
<h3 id="estimator" data-source-line="290" data-source-end-line="290">Estimator</h3>
<p>estimator</p>
</div>
</div>
</section>
<section id="same-center-different-widths" class="slide level2">
<h2></h2>
</section>
<section id="sec-linearity" class="slide level2 scrollable" data-source-line="330">
<h2>Linearity</h2>
<div class="callout"><h2 id="not-a-slide">Callout heading</h2></div>
</section>
</section>
<section id="footnotes" class="footnotes footnotes-end-of-document smaller scrollable" role="doc-endnotes"><h2>Footnotes</h2>
<ol><li><p>note</p></li></ol>
</section>
</div></div>
</body></html>`

const CHAPTER = `<!DOCTYPE html><html><body>
<main id="quarto-document-content">
<h1 class="title">Concentration</h1>
<section id="markov" class="level2" data-source-line="10">
<h2 data-number="1">Markov's Inequality</h2>
<section id="versatility" class="level3" data-source-line="20">
<h3>Versatility</h3>
</section>
</section>
</main>
</body></html>`

function extract(file, html, title) {
  const dir = mkdtempSync(join(tmpdir(), 'toc-deck-slide-names-'))
  try {
    writeFileSync(join(dir, file), html)
    writeFileSync(join(dir, 'page-info.json'), JSON.stringify([{ file, title }]))
    const log = console.log
    console.log = () => {}
    try {
      return extractHtmlToc(dir)
    } finally {
      console.log = log
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('a deck outline is its # sections and ## slides, by name, in order', () => {
  const toc = extract('deck.html', DECK, 'The Math of Ordinary Sampling')
  assert.deepEqual(
    toc.map(entry => [entry.level, entry.title, entry.anchor ?? null]),
    [
      ['chapter', 'The Math of Ordinary Sampling', null],
      ['section', 'Conditioning and Location', 'conditioning-and-location'],
      ['subsection', 'Our Estimator and Target', 'our-estimator-and-target'],
      ['subsection', 'Linearity', 'sec-linearity'],
    ],
  )
})

test('every deck row navigates to a slide id', () => {
  const toc = extract('deck.html', DECK, 'The Math of Ordinary Sampling')
  const slideIds = [...DECK.matchAll(/<section id="([^"]+)" class="[^"]*\bslide\b/g)].map(match => match[1])
  for (const entry of toc.filter(row => row.anchor)) {
    assert.ok(slideIds.includes(entry.anchor), `${entry.title} (#${entry.anchor}) is not a slide`)
  }
  assert.equal(toc.find(row => row.anchor === 'conditioning-and-location')?.line, 12)
})

test('a chapter keeps its ### headings', () => {
  const toc = extract('chapter.html', CHAPTER, '20 Concentration')
  assert.deepEqual(
    toc.map(entry => [entry.level, entry.title]),
    [
      ['chapter', '20 Concentration'],
      ['subsection', "Markov's Inequality"],
      ['subsubsection', 'Versatility'],
    ],
  )
})
