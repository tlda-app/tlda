import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { foldHiddenOnlySlides } from '../server/lib/slides-parser.mjs'
import { frameSrc, initialSrc, resolveSlideFrame, sectionSrc } from '../src/slideFramePlace'

const domBase = new JSDOM('<!doctype html><html><body></body></html>')
;(globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser = domBase.window.DOMParser

const RAW_DECK = `<!doctype html><html><body><div class="reveal"><div class="slides">
<section id="title-slide" class="quarto-title-block"><h1>Deck Title</h1></section>
<section>
  <section id="sec-one" class="title-slide slide level1"><h1 data-source-line="5">Section One</h1></section>
  <section id="s-open" class="slide level2"><h2 data-source-line="8">Open Slide</h2></section>
  <section id="s-lib" class="slide level2 library"><h2 data-source-line="14">Parked Slide</h2></section>
  <section id="s-after" class="slide level2"><h2 data-source-line="20">After Slide</h2></section>
</section>
<section>
  <section id="sec-lib" class="title-slide slide level1 library"><h1 data-source-line="30">Parked Section</h1></section>
  <section id="sec-lib-c1" class="slide level2"><h2 data-source-line="34">Parked Child</h2></section>
</section>
<section>
  <section id="sec-two" class="title-slide slide level1"><h1 data-source-line="42">Section Two</h1></section>
  <section id="s-two" class="slide level2"><h2 data-source-line="45">Slide Two</h2></section>
</section>
</div></div></body></html>`

const SERVED_FOLDED_DECK = foldHiddenOnlySlides(RAW_DECK)

function mockFetcher(html: string): typeof fetch {
  return (async () =>
    ({
      ok: true,
      status: 200,
      text: async () => html,
    }) as Response) as unknown as typeof fetch
}

test('resolveSlideFrame resolves placed slides without _tldaLibrary and .library slides with library: true', async () => {
  const fetchServed = mockFetcher(SERVED_FOLDED_DECK)

  const openRes = await resolveSlideFrame('/docs/p/deck.html', { kind: 'slide', slideId: 's-after' }, fetchServed)
  assert.deepEqual(openRes, { deck: true, at: { indexh: 1, indexv: 2 } })
  assert.equal(frameSrc('/docs/p/deck.html', openRes.deck ? openRes.at! : { indexh: 0, indexv: 0 }, openRes.deck ? openRes.library : false), '/docs/p/deck.html?_tldaH=1&_tldaV=2')

  const libRes = await resolveSlideFrame('/docs/p/deck.html', { kind: 'slide', slideId: 's-lib' }, fetchServed)
  assert.deepEqual(libRes, { deck: true, at: { indexh: 1, indexv: 2 }, library: true })
  assert.equal(
    frameSrc('/docs/p/deck.html', libRes.deck ? libRes.at! : { indexh: 0, indexv: 0 }, libRes.deck ? libRes.library : false),
    '/docs/p/deck.html?_tldaLibrary=1&_tldaH=1&_tldaV=2',
  )

  const secLibChildRes = await resolveSlideFrame('/docs/p/deck.html', { kind: 'slide', slideId: 'sec-lib-c1' }, fetchServed)
  assert.deepEqual(secLibChildRes, { deck: true, at: { indexh: 2, indexv: 1 }, library: true })

  const lineLibRes = await resolveSlideFrame('/docs/p/deck.html', { kind: 'line', line: 14 }, fetchServed)
  assert.deepEqual(lineLibRes, { deck: true, at: { indexh: 1, indexv: 2 }, library: true })
})

test('sectionSrc and initialSrc pass _tldaLine and #L<n> for non-deck HTML line previews', () => {
  const srcPlain = sectionSrc({
    mode: 'section',
    path: '/docs/course/chapters/ch1.html',
    place: { kind: 'line', line: 42 },
  })
  assert.equal(srcPlain, '/docs/course/chapters/ch1.html?_tldaLine=42#L42')

  const srcWithFile = initialSrc({
    mode: 'section',
    path: '/docs/course/chapters/ch1.html?v=2',
    place: { kind: 'line', line: 18, file: 'chapters/ch1.qmd' },
  })
  assert.equal(
    srcWithFile,
    '/docs/course/chapters/ch1.html?v=2&_tldaLine=18&_tldaLineFile=chapters%2Fch1.qmd#chapters%2Fch1.qmd:L18',
  )
})
