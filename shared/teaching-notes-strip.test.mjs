import assert from 'node:assert/strict'
import test from 'node:test'

import { assertNoTeachingNotes, stripTeachingNotes } from './teaching-notes-strip.mjs'
import { foldHiddenOnlySlides } from '../server/lib/slides-parser.mjs'

test('presenter notes and .discussion blocks are cut out, nested ones with them, and nothing else changes', () => {
  const page = '<!doctype html><html><head><title>Deck</title></head><body>\n'
    + '<section id="s1"><h2>One</h2><p>Shown.</p><aside class="notes"><p>Say this aloud.</p><div class="discussion"><p>nested</p></div></aside></section>\n'
    + '<div class="callout discussion" id="d1"><div><p>Agent note</p></div></div>\n'
    + '<p class="discussions-are-fine">Kept: a different class.</p><aside class="footnotes">Kept.</aside>\n'
    + '</body></html>\n'
  const { html, removed } = stripTeachingNotes(page)
  assert.equal(removed, 2)
  assert.equal(html, '<!doctype html><html><head><title>Deck</title></head><body>\n'
    + '<section id="s1"><h2>One</h2><p>Shown.</p></section>\n'
    + '\n'
    + '<p class="discussions-are-fine">Kept: a different class.</p><aside class="footnotes">Kept.</aside>\n'
    + '</body></html>\n')
  assert.deepEqual(stripTeachingNotes(html), { html, removed: 0 }, 'stripping again changes nothing')
})

test('a chapter or homework page\'s notes are a div, and a note callout is not notes', () => {
  const page = '<main><p>Kept.</p><div class="notes"><p>NOTES-TEXT</p></div>'
    + '<div class="callout callout-style-simple callout-note"><p>A note callout, kept.</p></div></main>'
  const { html, removed } = stripTeachingNotes(page)
  assert.equal(removed, 1)
  assert.doesNotMatch(html, /NOTES-TEXT/)
  assert.match(html, /callout-note/)
})

test('unwraps .agent-new spans, strips agent-new from multi-class/attributed elements, and removes non-tlda HTML comments while keeping structural markers', () => {
  const page = '<!doctype html><html><head><!--tlda-publication-head--><style>/* <!-- keep css --> */</style><!--/tlda-publication-head--></head><body>\n'
    + '<!-- SKIP CONVERSATION chat#10283144 -->\n'
    + '<p>Before <span class="agent-new">reviewed <em>math</em> <span class="agent-new">nested</span></span> after.</p>\n'
    + '<p><span class="fragment agent-new">Fragment kept</span> <span id="anchor" class="agent-new">Id kept</span></p>\n'
    + '<div class="callout agent-new"><p>Box</p></div>\n'
    + '<script>const tpl = "<!-- keep in js -->";</script>\n'
    + '<!-- reveal.js plugins -->\n'
    + '<!--tlda-file-app-switch--><a href="app.html" hidden>App</a><!--/tlda-file-app-switch--></body></html>\n'
  assert.throws(() => assertNoTeachingNotes(page, 'deck.html'), /unstripped HTML comment|agent-new/)
  const { html, removed } = stripTeachingNotes(page)
  assert.equal(removed, 7)
  assert.equal(html, '<!doctype html><html><head><!--tlda-publication-head--><style>/* <!-- keep css --> */</style><!--/tlda-publication-head--></head><body>\n'
    + '\n'
    + '<p>Before reviewed <em>math</em> nested after.</p>\n'
    + '<p><span class="fragment">Fragment kept</span> <span id="anchor">Id kept</span></p>\n'
    + '<div class="callout"><p>Box</p></div>\n'
    + '<script>const tpl = "<!-- keep in js -->";</script>\n'
    + '\n'
    + '<!--tlda-file-app-switch--><a href="app.html" hidden>App</a><!--/tlda-file-app-switch--></body></html>\n')
  assert.doesNotThrow(() => assertNoTeachingNotes(html, 'deck.html'))
  assert.deepEqual(stripTeachingNotes(html), { html, removed: 0 })
})

test('assertNoTeachingNotes refuses unhidden .library slide sections and accepts folded ones (counterfactual + positive control)', () => {
  const unhiddenDeck = '<html><body><div class="reveal"><div class="slides">'
    + '<section id="intro" class="slide level2"><h2>Intro</h2></section>'
    + '<section id="lib-slide" class="slide level2 library"><h2>Extra</h2></section>'
    + '<section><section id="lib-sec" class="title-slide slide level1 library"><h1>Bank</h1></section>'
    + '<section id="lib-child" class="slide level2"><h2>Child</h2></section></section>'
    + '</div></div></body></html>'
  assert.throws(() => assertNoTeachingNotes(unhiddenDeck, 'deck.html'), /unhidden \.library slide section \(#lib-slide\)/)
  const halfHidden = unhiddenDeck.replace('id="lib-slide" class="slide level2 library"', 'id="lib-slide" class="slide level2 library" data-visibility="hidden"')
    .replace('id="lib-sec" class="title-slide slide level1 library"', 'id="lib-sec" class="title-slide slide level1 library" data-visibility="hidden"')
  assert.throws(() => assertNoTeachingNotes(halfHidden, 'deck.html'), /unhidden \.library slide section \(#lib-child\)/)
  const folded = foldHiddenOnlySlides(unhiddenDeck, { includeLibrary: false })
  assert.doesNotThrow(() => assertNoTeachingNotes(folded, 'deck.html'))
})
