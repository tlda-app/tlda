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
// When the manifest and reveal disagreed by one slide, every later rect sat one
// page left of its slide on nsw-identification-nov03 (Advance stepped the next
// slide's fragments; tall slides clipped). A slide holding only a hidden div is
// now marked data-visibility="hidden" in the served deck, so reveal drops it
// and the manifest skips it too; the two still agree.
test('hidden-div slides and visibility-hidden slides are not pages, as the served deck shows them', () => {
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
  assert.deepEqual(slides.map(s => s.id), ['title-slide', 'plain', 'grouped', 'v-one', 'v-two'])
  assert.deepEqual(slides.map(s => [s.indexh, s.indexv]), [[0, 0], [1, 0], [2, 0], [3, 0], [3, 1]])
})

// A hidden block before the first heading gets a slide of its own, which
// reveal shows as an empty page (slide 2 on nsw-identification-nov03, Nov 5).
// Skip, Nov 9: hide it. The served deck moves the block into the next slide
// and marks the empty section data-visibility="hidden"; the build's HTML and
// the served HTML must then give the same page list.
test('a hidden-only slide is not a page, and folding it keeps its content in the next slide', async () => {
  const { foldHiddenOnlySlides } = await import('./slides-parser.mjs')
  const deck = DECK.replace(
    '<section id="plain"',
    '<section class="slide level2">\n<div class="hidden">\n<p data-source-line="13"><span class="math display">\\gdef\\m{M}</span></p>\n<div class="inner">x</div>\n</div>\n</section>\n' +
    '<section id="plain"',
  )
  const raw = parseRevealSlides(deck).slides
  const folded = foldHiddenOnlySlides(deck)
  assert.equal(raw.some(s => s.id === ''), false, 'the empty page is not in the build list')
  assert.deepEqual(parseRevealSlides(folded).slides, raw, 'the served deck gives the same page list')
  assert.match(folded, /<section class="slide level2" data-visibility="hidden"><\/section>/)
  assert.match(folded, /<section id="plain"[^>]*>\n<div class="hidden">\n<p><span class="math display">\\gdef\\m\{M\}<\/span><\/p>\n<div class="inner">x<\/div>\n<\/div>\n/, 'its content moves to the start of the next slide without its source stamp')
  assert.equal(foldHiddenOnlySlides(DECK), DECK, 'a deck without one is unchanged')
})

test('a slide with visible content beside a hidden div stays a page', () => {
  const deck = DECK.replace('<section id="plain"', '<section id="setup" class="slide level2"><h2>Setup</h2><div class="hidden">x</div></section>\n<section id="plain"')
  assert.ok(parseRevealSlides(deck).slides.some(s => s.id === 'setup'))
})

test('.library slides and # Section {.library} wrappers are hidden, uncounted, and do not advance indexh', async () => {
  const { foldHiddenOnlySlides } = await import('./slides-parser.mjs')
  const rawDeck = `<!doctype html><html><body><div class="reveal"><div class="slides">
<section id="title-slide" class="quarto-title-block"><h1>Deck Title</h1></section>
<section>
  <section id="sec-one" class="title-slide slide level1"><h1>Section One</h1></section>
  <section id="s-open" class="slide level2"><h2>Open</h2></section>
  <section id="s-lib" class="slide level2 library"><h2>In Library</h2></section>
  <section id="s-locked" class="slide level2 locked"><h2>Locked Slide</h2></section>
</section>
<section>
  <section id="sec-lib" class="title-slide slide level1 library"><h1>Library Section</h1></section>
  <section id="sec-lib-c1" class="slide level2"><h2>Lib Child 1</h2></section>
  <section id="sec-lib-c2" class="slide level2"><h2>Lib Child 2</h2></section>
</section>
<section>
</section>
<section>
  <section id="sec-locked" class="title-slide slide level1 locked"><h1>Locked Section</h1></section>
  <section id="sec-locked-child" class="slide level2"><h2>Inherited Locked</h2></section>
</section>
</div></div></body></html>`

  const rawParsed = parseRevealSlides(rawDeck).slides
  const folded = foldHiddenOnlySlides(rawDeck)
  const foldedParsed = parseRevealSlides(folded).slides

  assert.deepEqual(
    rawParsed.map(s => [s.id, s.indexh, s.indexv, Boolean(s.locked)]),
    [
      ['title-slide', 0, 0, false],
      ['sec-one', 1, 0, false],
      ['s-open', 1, 1, false],
      ['s-locked', 1, 2, true],
      ['sec-locked', 2, 0, true],
      ['sec-locked-child', 2, 1, true],
    ],
  )
  assert.deepEqual(foldedParsed, rawParsed, 'folded HTML and raw HTML produce identical slide addresses')
  assert.match(folded, /<section id="s-lib" class="slide level2 library" data-visibility="hidden">/)
  assert.match(folded, /<section id="sec-lib-c1" class="slide level2 library" data-visibility="hidden">/)
  assert.match(folded, /<section data-visibility="hidden">\s*<section id="sec-lib"/, 'all-hidden horizontal wrapper is marked data-visibility="hidden"')
  assert.match(folded, /<section id="sec-locked-child" class="slide level2 locked" data-locked="true">/)

  const unfoldedLibrary = foldHiddenOnlySlides(rawDeck, { includeLibrary: true })
  assert.doesNotMatch(
    unfoldedLibrary,
    /<section id="s-lib"[^>]*data-visibility="hidden"/,
    'includeLibrary keeps standalone .library slides visible for library preview iframes',
  )
  assert.doesNotMatch(
    unfoldedLibrary,
    /<section id="sec-lib-c1"[^>]*data-visibility="hidden"/,
    'includeLibrary keeps # Section {.library} child slides visible for library preview iframes',
  )
  assert.doesNotMatch(
    unfoldedLibrary,
    /<section data-visibility="hidden">\s*<section id="sec-lib"/,
    'includeLibrary keeps # Section {.library} horizontal wrapper visible',
  )
  assert.match(
    unfoldedLibrary,
    /<section id="sec-locked-child" class="slide level2 locked" data-locked="true">/,
    'includeLibrary still propagates section-inherited locks',
  )
})

test('extractSlideTitle decodes HTML entities in standalone and vertical slides without double-decoding', () => {
  const html = `<!doctype html><html><body><div class="reveal"><div class="slides">
<section id="title-slide" class="quarto-title-block"><h1>Residents With vs.&nbsp;Without 4-Year Degrees &amp; More</h1></section>
<section>
  <section id="sec-cond" class="title-slide slide level1"><h1>Conditioning &mdash; Overview</h1></section>
  <section id="unbiased" class="slide level2"><h2>Conditional vs.&nbsp;Unconditional Unbiasedness (&amp;nbsp;)</h2></section>
</section>
</div></div></body></html>`
  const info = deckPageInfo(html, 'conditioning-nov12.html')
  assert.deepEqual(
    info.slides.map(s => s.title),
    [
      'Residents With vs. Without 4-Year Degrees & More',
      'Conditioning — Overview',
      'Conditional vs. Unconditional Unbiasedness (&nbsp;)',
    ],
  )
  assert.equal(info.title, 'Residents With vs. Without 4-Year Degrees & More')
})
