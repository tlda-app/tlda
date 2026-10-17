import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM, VirtualConsole } from 'jsdom'

import { injectSlidesBridge } from './html-injector.mjs'

const deckHtml = '<html><head></head><body class="quarto-light"><div class="reveal"><div class="slides"></div></div></body></html>'

// A deck-mode iframe hides Reveal's native controls only once tlda's own
// navigator is up to replace them. The default state of a deck is native
// controls visible; the parent posts {type:'tlda-nav-active'} on navigator
// mount/unmount and whenever the iframe reports ready. No navigator, no hiding.

test('deck bridge hides native controls only on the navigator handshake', () => {
  const out = injectSlidesBridge(deckHtml)
  assert.match(out, /tlda-nav-active/, 'handshake listener present')
  assert.match(out, /function setTldaNavActive/, 'handshake setter present')
  assert.match(out, /setTldaNavActive\(tldaNavWanted\)/, 'init applies the stored handshake state')
  // init's unconditional style block carries layout rules only — the hiding
  // rules join it solely on the legacy per-slide path.
  // The end marker is searched from the start of the rules block, not from the
  // top of the bridge: other features build their own <style> earlier in the
  // script (ensureGestaltStyle, for the mid-zoom deck sketch), and an unanchored
  // search finds one of those and slices backwards to an empty string, which
  // passes every content assertion below for the wrong reason.
  const rulesStart = out.indexOf('var styleRules = [')
  const rulesBlock = out.slice(rulesStart, out.indexOf('var style = document.createElement', rulesStart))
  assert.match(rulesBlock, /overflow: visible/, 'layout rules still unconditional')
  assert.doesNotMatch(rulesBlock, /\.reveal \.controls/, 'no unconditional controls hide')
  assert.match(out, /if \(!deckMode\) styleRules = styleRules\.concat\(tldaNavHideRules\)/, 'legacy path keeps its hide')
})

test('deck bridge restores native config when the navigator goes away', () => {
  const out = injectSlidesBridge(deckHtml)
  assert.match(out, /tldaNativeConfig/, 'pre-existing config captured for restore')
  assert.match(out, /tldaNavStyle\) \{ tldaNavStyle\.remove/, 'hide style removed on release')
})

test('mid-zoom Writing keeps its addressed slide detailed without changing Preview detail or layout', async () => {
  // Execute the emitted bridge, including its normal goto listener. This is
  // a wire/DOM diagnostic; the retained real Power failure still needs a new
  // canonical native check after the source is accepted and served.
  for (const writing of [false, true]) {
    const errors = []
    const virtualConsole = new VirtualConsole()
    virtualConsole.on('jsdomError', error => errors.push(error))
    const html = '<html><head></head><body><div class="reveal"><div class="slides">' +
      '<section id="first" data-h="0"><h2>First</h2></section>' +
      '<section id="stack"><section id="second" data-h="1" data-v="0"><h2>Second</h2><p class="fragment">Fragment</p></section>' +
      '<section id="third" data-h="1" data-v="1"><h2>Third</h2></section></section>' +
      '</div></div></body></html>'
    const dom = new JSDOM(html, {
      url: `https://app.test/deck.html?_tldaDeck=1${writing ? '&_tldaWriting=1' : ''}`,
      runScripts: 'outside-only', virtualConsole,
    })
    try {
      const { window } = dom
      const { document } = window
      const slides = [...document.querySelectorAll('section[data-h]')]
      let current = slides[0]
      Object.defineProperty(window, 'parent', { value: { postMessage() {} } })
      window.Reveal = {
        isReady: () => true, on() {}, configure() {},
        getConfig: () => ({ width: 1290, height: 1000 }), getScale: () => 1,
        getCurrentSlide: () => current,
        getIndices: (slide = current) => ({ h: Number(slide.dataset.h), v: Number(slide.dataset.v || 0) }),
        getSlide: (h, v) => slides.find(slide => Number(slide.dataset.h) === h && Number(slide.dataset.v || 0) === v),
        slide(h, v) { current = this.getSlide(h, v) },
      }
      for (const match of injectSlidesBridge(html).matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) window.eval(match[1])
      await new Promise(resolve => window.setTimeout(resolve, 80))
      assert.deepEqual(errors, [], 'the generated bridge must initialize without swallowed errors')
      const send = data => window.dispatchEvent(new window.MessageEvent('message', { data }))
      const revealed = () => [...document.querySelectorAll('section.tlda-gestalt-reveal')].map(slide => slide.id)
      const before = slides.map(slide => slide.getAttribute('style'))
      send({ type: 'tlda-slide-goto', indexh: 1, indexv: 0 })
      assert.equal(current.id, 'second', 'the ordinary goto listener really ran')
      send({ type: 'tlda-gestalt', on: true })
      assert.equal(document.documentElement.classList.contains('tlda-gestalt'), true)
      assert.deepEqual(revealed(), writing ? ['stack', 'second'] : [])
      send({ type: 'tlda-gestalt-reveal', slide: { h: 0, v: 0 } })
      assert.deepEqual(revealed(), ['first'], 'hover still reveals its own target')
      if (!writing) {
        send({ type: 'tlda-gestalt', on: true })
        assert.deepEqual(revealed(), ['first'], 'repeated Preview sketch announcements retain its existing hover detail')
      }
      send({ type: 'tlda-gestalt-reveal', slide: null })
      assert.deepEqual(revealed(), writing ? ['stack', 'second'] : [], 'hover leave restores only the Writing selection')
      send({ type: 'tlda-slide-goto', indexh: 1, indexv: 1 })
      assert.deepEqual(revealed(), writing ? ['stack', 'third'] : [])
      assert.equal(document.querySelector('.fragment').classList.contains('visible'), false, 'detail does not advance fragments')
      send({ type: 'tlda-gestalt', on: false })
      assert.deepEqual(revealed(), [], 'full detail clears sketch exceptions normally')
      send({ type: 'tlda-gestalt', on: true })
      assert.deepEqual(revealed(), writing ? ['stack', 'third'] : [], 'a later mid-zoom transition restores the addressed Writing slide')
      assert.deepEqual(slides.map(slide => slide.getAttribute('style')), before, 'selection/detail never alters authored geometry or writing space')
      assert.deepEqual(errors, [])
    } finally { dom.window.close() }
  }
})
