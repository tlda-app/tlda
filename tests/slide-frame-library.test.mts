import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { foldHiddenOnlySlides } from '../server/lib/slides-parser.mjs'
import { htmlIframeElements } from '../src/htmlIframeRegistry'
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

test('resolveSlideFrame reuses a layout-ready live deck contentDocument without fetching and falls back when unready or mismatched', async () => {
  const scrollDom = new JSDOM(`<!doctype html><html><body><div class="reveal"><div class="slides">
    <div class="scroll-page" style="--tlda-section-top: 0px;"><section id="title-slide" data-index-h="0" data-index-v="0"><h1>Deck Title</h1></section></div>
    <div class="scroll-page" style="--tlda-section-top: 1000px;"><section id="s-open" data-index-h="1" data-index-v="1"><h2 data-source-line="8">Open Slide</h2></section></div>
    <div class="scroll-page" style="--tlda-section-top: 2000px;"><section id="s-after" data-index-h="1" data-index-v="2"><h2 data-source-line="20">After Slide</h2></section></div>
  </div></div></body></html>`)
  let fetchCalls = 0
  const countingFetcher = (async () => {
    fetchCalls++
    return { ok: true, status: 200, text: async () => SERVED_FOLDED_DECK } as Response
  }) as unknown as typeof fetch

  const shapeId = 'shape:live-deck-test'
  htmlIframeElements.set(shapeId, {
    src: 'https://tlda.invalid/docs/p/deck.html?_tldaDeck=1&view=scroll&_tldaShape=shape:live-deck-test',
    contentDocument: scrollDom.window.document,
    contentWindow: { location: { href: 'https://tlda.invalid/docs/p/deck.html?_tldaDeck=1&view=scroll&_tldaShape=shape:live-deck-test' } },
  } as unknown as HTMLIFrameElement)

  try {
    const bySlide = await resolveSlideFrame('/docs/p/deck.html', { kind: 'slide', slideId: 's-after' }, countingFetcher)
    assert.deepEqual(bySlide, { deck: true, at: { indexh: 1, indexv: 2 } })
    assert.equal(fetchCalls, 0, 'live same-build deck frame resolves slideId with 0 fetches')

    const byLine = await resolveSlideFrame('/docs/p/deck.html', { kind: 'line', line: 20 }, countingFetcher)
    assert.deepEqual(byLine, { deck: true, at: { indexh: 1, indexv: 2 } })
    assert.equal(fetchCalls, 0, 'live same-build deck frame resolves source line with 0 fetches')

    const byTop = await resolveSlideFrame('/docs/p/deck.html', { kind: 'slide', slideId: '' }, countingFetcher)
    assert.deepEqual(byTop, { deck: true, at: { indexh: 0, indexv: 0 } })
    assert.equal(fetchCalls, 0, 'live same-build deck frame resolves top slide with 0 fetches')

    // Fallback when pathname differs:
    const otherPath = await resolveSlideFrame('/docs/other/deck.html', { kind: 'slide', slideId: 's-after' }, countingFetcher)
    assert.deepEqual(otherPath, { deck: true, at: { indexh: 1, indexv: 2 } })
    assert.equal(fetchCalls, 1, 'mismatched pathname falls back to fetcher')

    // Fallback when _tldaDeck=1 frame is not layout-ready (--tlda-section-top missing):
    for (const page of scrollDom.window.document.querySelectorAll<HTMLElement>('.scroll-page')) {
      page.style.removeProperty('--tlda-section-top')
    }
    const unready = await resolveSlideFrame('/docs/p/deck.html', { kind: 'slide', slideId: 's-after' }, countingFetcher)
    assert.deepEqual(unready, { deck: true, at: { indexh: 1, indexv: 2 } })
    assert.equal(fetchCalls, 2, 'unlaid-out deck frame falls back to fetcher')
  } finally {
    htmlIframeElements.delete(shapeId)
    scrollDom.window.close()
  }
})

test('resolveSlideFrame deduplicates concurrent in-flight fetches for the same path and clears after settle', async () => {
  let fetchCalls = 0
  let releaseFetch!: () => void
  const gate = new Promise<void>(resolve => { releaseFetch = resolve })
  const slowFetcher = (async () => {
    fetchCalls++
    await gate
    return { ok: true, status: 200, text: async () => SERVED_FOLDED_DECK } as Response
  }) as unknown as typeof fetch

  const pending = Promise.all([
    resolveSlideFrame('/docs/p/concurrent-deck.html', { kind: 'slide', slideId: '' }, slowFetcher),
    resolveSlideFrame('/docs/p/concurrent-deck.html', { kind: 'slide', slideId: 's-after' }, slowFetcher),
    resolveSlideFrame('/docs/p/concurrent-deck.html', { kind: 'line', line: 20 }, slowFetcher),
  ])
  releaseFetch()
  const [topRes, slideRes, lineRes] = await pending
  assert.equal(fetchCalls, 1, 'three concurrent callers share a single in-flight fetch')
  assert.deepEqual(topRes, { deck: true, at: { indexh: 0, indexv: 0 } })
  assert.deepEqual(slideRes, { deck: true, at: { indexh: 1, indexv: 2 } })
  assert.deepEqual(lineRes, { deck: true, at: { indexh: 1, indexv: 2 } })

  // After the in-flight promise settles, a later call issues a fresh fetch rather than serving stale HTML.
  await resolveSlideFrame('/docs/p/concurrent-deck.html', { kind: 'slide', slideId: 's-open' }, slowFetcher)
  assert.equal(fetchCalls, 2, 'subsequent call after settle issues a fresh fetch')
})
