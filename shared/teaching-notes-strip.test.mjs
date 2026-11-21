import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { parse } from 'parse5'

import { assertNoTeachingNotes, isTldaStructuralComment, stripTeachingNotes } from './teaching-notes-strip.mjs'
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

function summarizePublishedDeckHtml(html) {
  let presenterNotes = 0
  let nonStructuralComments = 0
  let chatMarkerComments = 0
  const structuralMarkers = []
  const leafSlides = []
  const ids = new Set()
  const hrefs = []
  const visit = node => {
    if (node.nodeName === '#comment') {
      if (isTldaStructuralComment(node.data)) structuralMarkers.push(node.data)
      else {
        nonStructuralComments += 1
        if (/chat#\d+|tlda-chat|10\d{5,}/i.test(node.data)) chatMarkerComments += 1
      }
      return
    }
    if (node.tagName) {
      const id = node.attrs?.find(attr => attr.name === 'id')?.value
      if (id) ids.add(id)
      const href = node.attrs?.find(attr => attr.name === 'href')?.value
      if (node.tagName === 'a' && href) hrefs.push(href)
      const cls = new Set(String(node.attrs?.find(attr => attr.name === 'class')?.value || '').split(/\s+/).filter(Boolean))
      if ((node.tagName === 'aside' || node.tagName === 'div') && cls.has('notes')) presenterNotes += 1
      if (node.tagName === 'section' && (cls.has('slide') || id === 'title-slide')) {
        const hasChildSlide = (node.childNodes || []).some(child => child.tagName === 'section')
        if (!hasChildSlide) {
          let heading = ''
          const findHeading = item => {
            if (/^h[1-6]$/.test(item.tagName || '') && !heading) {
              const parts = []
              const walkText = cur => {
                if (cur.nodeName === '#text') parts.push(cur.value)
                for (const sub of cur.childNodes || []) walkText(sub)
              }
              walkText(item)
              heading = parts.join('').trim().replace(/\s+/g, ' ')
            }
            for (const sub of item.childNodes || []) findHeading(sub)
          }
          findHeading(node)
          leafSlides.push({ id: id || null, heading })
        }
      }
    }
    for (const child of node.childNodes || []) visit(child)
    if (node.content) visit(node.content)
  }
  visit(parse(html))
  return { presenterNotes, nonStructuralComments, chatMarkerComments, structuralMarkers, leafSlides, ids, hrefs }
}

test('comment-only published deck gate: strips 34 chat-marker comments with zero presenter notes while preserving publication markers, schedule link, 21 body slides through Making the Case, and homework anchors', () => {
  const slideDefs = Array.from({ length: 21 }, (_, idx) => {
    const n = idx + 1
    if (n === 4) return { id: 'their-peers', title: 'Their Peers' }
    if (n === 9) return { id: 'what-do-we-do-about-it', title: 'What Do We Do About It?' }
    if (n === 15) return { id: 'neymans-formula', title: 'Variance Formula' }
    if (n === 21) return { id: 'making-the-case', title: 'Making the Case' }
    return { id: `slide-${n}`, title: `Slide ${n}` }
  })
  const chatComments = Array.from({ length: 34 }, (_, idx) => `<!-- internal reference chat#${10000000 + idx} -->`).join('\n')
  const extraComments = Array.from({ length: 8 }, (_, idx) => `<!-- build note ${idx + 1} -->`).join('\n')
  const deck = [
    '<!doctype html><html><head>',
    '<!--tlda-publication-head--><meta name="viewport" content="width=device-width"><!--/tlda-publication-head-->',
    '</head><body>',
    '<nav><a id="schedule-link" href="../../index.html">Schedule</a></nav>',
    chatComments,
    extraComments,
    '<div class="reveal"><div class="slides">',
    '<section id="title-slide" class="quarto-title-block center"><h1>Precision and Power</h1></section>',
    ...slideDefs.map(slide => `<section id="${slide.id}" class="slide level2"><h2>${slide.title}</h2><p>Body.</p></section>`),
    '</div></div>',
    '<!--tlda-publication-body--><script>window.__pub = 1;</script><!--/tlda-publication-body-->',
    '<!--tlda-file-app-switch--><a href="../../../app.html?location=static%2Fbook%2Fdecks%2Fexample-deck.html" hidden>Open in App</a><!--/tlda-file-app-switch-->',
    '</body></html>',
  ].join('\n')

  const before = summarizePublishedDeckHtml(deck)
  assert.equal(before.presenterNotes, 0)
  assert.equal(before.chatMarkerComments, 34)
  assert.equal(before.nonStructuralComments, 42)
  assert.throws(() => assertNoTeachingNotes(deck, 'static/book/decks/example-deck.html'), /unstripped HTML comment/)

  const { html: stripped, removed } = stripTeachingNotes(deck)
  assert.equal(removed, 42)
  assert.doesNotThrow(() => assertNoTeachingNotes(stripped, 'static/book/decks/example-deck.html'))

  const after = summarizePublishedDeckHtml(stripped)
  assert.equal(after.presenterNotes, 0)
  assert.equal(after.chatMarkerComments, 0)
  assert.equal(after.nonStructuralComments, 0)
  assert.deepEqual(after.structuralMarkers, [
    'tlda-publication-head',
    '/tlda-publication-head',
    'tlda-publication-body',
    '/tlda-publication-body',
    'tlda-file-app-switch',
    '/tlda-file-app-switch',
  ])
  assert.ok(after.hrefs.includes('../../index.html'))
  assert.equal(after.leafSlides.length, 22)
  assert.equal(after.leafSlides.length - 1, 21)
  assert.deepEqual(after.leafSlides, before.leafSlides)
  assert.deepEqual(after.leafSlides.at(-1), { id: 'making-the-case', heading: 'Making the Case' })
  for (const anchor of ['their-peers', 'what-do-we-do-about-it', 'neymans-formula']) {
    assert.ok(after.ids.has(anchor), `expected anchor #${anchor} preserved`)
  }
})

test('optional live Git-blob regression check for comment-only published deck', {
  skip: !(process.env.TLDA_COMMENT_FIXTURE_REPO && process.env.TLDA_COMMENT_FIXTURE_BLOB),
}, () => {
  const raw = execFileSync(
    'git',
    ['-C', process.env.TLDA_COMMENT_FIXTURE_REPO, 'cat-file', '-p', process.env.TLDA_COMMENT_FIXTURE_BLOB],
    { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
  )
  const before = summarizePublishedDeckHtml(raw)
  assert.equal(before.presenterNotes, 0)
  assert.equal(before.chatMarkerComments, 34)
  assert.throws(() => assertNoTeachingNotes(raw, 'published-deck.html'), /unstripped HTML comment/)

  const { html: stripped, removed } = stripTeachingNotes(raw)
  assert.equal(removed, before.nonStructuralComments)
  assert.doesNotThrow(() => assertNoTeachingNotes(stripped, 'published-deck.html'))

  const after = summarizePublishedDeckHtml(stripped)
  assert.equal(after.chatMarkerComments, 0)
  assert.equal(after.nonStructuralComments, 0)
  assert.deepEqual(after.structuralMarkers, before.structuralMarkers)
  assert.ok(after.structuralMarkers.includes('tlda-publication-head'))
  assert.ok(after.structuralMarkers.includes('tlda-publication-body'))
  assert.ok(after.structuralMarkers.includes('tlda-file-app-switch'))
  assert.equal(after.leafSlides.length - 1, 21)
  assert.deepEqual(after.leafSlides, before.leafSlides)
  assert.deepEqual(after.leafSlides.at(-1), { id: 'making-the-case', heading: 'Making the Case' })
  for (const anchor of ['their-peers', 'what-do-we-do-about-it', 'neymans-formula']) {
    assert.ok(after.ids.has(anchor), `expected homework anchor #${anchor} preserved`)
  }
})
