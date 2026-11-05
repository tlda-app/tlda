import test from 'node:test'
import assert from 'node:assert/strict'
import { countFragmentSteps, deckPageInfo, firstSourceLine, firstSourceStamp, hasSlidesContainer, parseRevealSlides } from './slides-parser.mjs'

// Slide/fragment/source extraction from reveal HTML. The frame model pins the
// bridge contract: distinct fragment groups per slide (shared index counts
// once), frames = steps + 1, matching what the linearizer walk reports at
// runtime. Source lines come from build-time data-source-line stamps.

const DECK = `<!doctype html><html><head><meta charset="utf-8"><title>Deck</title></head><body>
<div class="reveal"><div class="slides">
<section id="title-slide" class="quarto-title-block"><h1>Deck Title</h1></section>
<section id="plain" class="slide level2"><h2 data-source-line="9">Plain</h2><p data-source-line="11">words</p></section>
<section id="grouped" class="slide level2"><h2 data-source-line="20">Grouped</h2>
<p class="fragment" data-fragment-index="0">a</p>
<p class="fragment" data-fragment-index="0">b</p>
<p class="fragment" data-fragment-index="1">c</p>
<p class="fragment">d</p>
<span data-fragment-index="2">katex-grouped</span>
<span data-fragment-index="oops">katex-unguarded</span>
</section>
<section id="verticals">
<section id="v-one" class="slide level2"><h2>V One</h2></section>
<section id="v-two" class="slide level2"><h2>V Two</h2><p class="fragment">e</p></section>
</section>
</div></div>
<script>Reveal.initialize({ width: 1290, height: 1000 })</script>
</body></html>
`

test('slides parse in order with titles, ids and addresses', () => {
  assert.equal(hasSlidesContainer(DECK), true)
  const { slides, width, height } = parseRevealSlides(DECK)
  assert.deepEqual(slides.map(s => s.id), ['title-slide', 'plain', 'grouped', 'v-one', 'v-two'])
  assert.deepEqual(slides.map(s => s.title), ['Deck Title', 'Plain', 'Grouped', 'V One', 'V Two'])
  assert.deepEqual(slides.map(s => [s.indexh, s.indexv]), [[0, 0], [1, 0], [2, 0], [3, 0], [3, 1]])
  assert.deepEqual([width, height], [1290, 1000])
})

test('only the generated title class identifies metadata source, including in page info', () => {
  const { slides } = parseRevealSlides(DECK)
  assert.equal(slides[0].sourceKind, 'title-metadata')
  assert.ok(slides.slice(1).every(slide => slide.sourceKind === undefined))
  assert.equal(deckPageInfo(DECK, 'deck.html').slides[0].sourceKind, 'title-metadata')
  const ordinary = DECK.replace('class="quarto-title-block"', 'class="slide no-quarto-title-block"')
  assert.equal(parseRevealSlides(ordinary).slides[0].sourceKind, undefined)
})

test('grouped fragments count once per shared index; frames add the base state', () => {
  const { slides } = parseRevealSlides(DECK)
  const byId = Object.fromEntries(slides.map(s => [s.id, s]))
  assert.equal(byId['title-slide'].fragmentSteps, 0)
  assert.equal(byId['plain'].fragmentSteps, 0)
  // Two index-0 fragments share one step; index 1, the unindexed fragment,
  // and the KaTeX numeric-index span each add one. The non-numeric index
  // without a class never becomes a fragment (shim gate), so it adds none.
  assert.equal(byId['grouped'].fragmentSteps, 4)
  assert.equal(byId['grouped'].frames, 5)
  assert.equal(byId['v-two'].fragmentSteps, 1)
  assert.equal(byId['v-two'].frames, 2)
})

test('countFragmentSteps mirrors the bridge rule on edge spellings', () => {
  assert.equal(countFragmentSteps(`<p class="fragment">x</p>`), 1)
  assert.equal(countFragmentSteps(`<p class='frag fragment other'>x</p>`), 1)
  assert.equal(countFragmentSteps(`<p class="fragments">x</p>`), 0)
  assert.equal(countFragmentSteps(`<p class="fragment" data-fragment-index="">x</p>`), 1)
  assert.equal(countFragmentSteps(`<p>x</p><!-- <p class="fragment">nope</p> -->`), 0)
  assert.equal(countFragmentSteps(`<p data-fragment-index='3'>x</p>`), 1)
})

test('sourceLine is the slide topmost stamp or null without stamps', () => {
  const { slides } = parseRevealSlides(DECK)
  const byId = Object.fromEntries(slides.map(s => [s.id, s]))
  assert.equal(byId['plain'].sourceLine, 9)
  assert.equal(byId['grouped'].sourceLine, 20)
  assert.equal(byId['title-slide'].sourceLine, null)
  assert.equal(firstSourceLine(`<h2>No stamps</h2>`), null)
  assert.equal(firstSourceLine(`<p data-source-line='7'>x</p>`), 7)
})

test('sourceLineIsHeading is true only when the stamp sits on the heading', () => {
  assert.deepEqual(firstSourceStamp(`<h2 data-source-line="9">Plain</h2>`), { line: 9, isHeading: true })
  assert.deepEqual(firstSourceStamp(`<H2 DATA-SOURCE-LINE='9'>Plain</H2>`), { line: 9, isHeading: true })
  // Stamped paragraph above an unstamped heading: the line is the block's.
  assert.deepEqual(
    firstSourceStamp(`<p data-source-line="4">kicker</p><h2>Title</h2>`),
    { line: 4, isHeading: false },
  )
  assert.equal(firstSourceStamp(`<h2>No stamps</h2>`), null)
  assert.equal(firstSourceStamp(`<!-- <h2 data-source-line="9">nope</h2> -->`), null)
  const { slides } = parseRevealSlides(DECK)
  const byId = Object.fromEntries(slides.map(s => [s.id, s]))
  assert.equal(byId['plain'].sourceLineIsHeading, true)
  assert.equal(byId['title-slide'].sourceLineIsHeading, null)
})

test('deckPageInfo carries the address space including frames and lines', () => {
  const deck = deckPageInfo(DECK, 'deck.html')
  assert.equal(deck.file, 'deck.html')
  assert.equal(deck.slides.length, 5)
  const grouped = deck.slides.find(s => s.id === 'grouped')
  assert.deepEqual(
    [grouped.index, grouped.indexh, grouped.indexv, grouped.fragmentSteps, grouped.frames, grouped.sourceLine],
    [2, 2, 0, 4, 5, 20],
  )
})

test('non-deck html yields no slides', () => {
  const { slides } = parseRevealSlides(`<html><body><main><h1>No</h1></main></body></html>`)
  assert.deepEqual(slides, [])
})

// The manifest is reveal's page list. Reveal's scroll view builds a page for
// every section it keeps, and it drops only `data-visibility="hidden"` ones.
// A slide whose content is a `::: {.hidden}` div is kept, so it is counted:
// skipping it put every later rect one page left of its slide on
// nsw-identification-nov03 (Advance stepped the next slide's fragments; the
// 32-height extent never matched the 31-rect layout, so tall slides clipped).
test('hidden-div slides are counted like reveal counts them; visibility-hidden slides are not', () => {
  const deck = DECK.replace(
    '<section id="plain"',
    '<section class="slide level2 scrollable"><div class="hidden"><div class="cell">setup</div></div></section>\n' +
    '<section id="gone" class="slide level2" data-visibility="hidden"><h2>Gone</h2></section>\n' +
    '<section id="plain"',
  ).replace(
    '<section id="v-two"',
    '<section id="v-gone" class="slide level2" data-visibility="hidden"><h2>V Gone</h2></section>\n<section id="v-two"',
  )
  const { slides } = parseRevealSlides(deck)
  assert.deepEqual(slides.map(s => s.id), ['title-slide', '', 'plain', 'grouped', 'v-one', 'v-two'])
  assert.deepEqual(slides.map(s => [s.indexh, s.indexv]), [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [4, 1]])
})
