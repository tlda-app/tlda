import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { injectPublicationBridge, injectSlidesBridge } from '../server/lib/html-injector.mjs'
import { formatViewingHint } from '../mcp-server/viewing-hint.mjs'
import { renderReferencePreview } from '../src/fleet/reference-preview.mjs'
import { deckLayout } from '../src/loaders/deckLayout.ts'
import {
  clearLiveDeckLayout,
  recordLiveDeckLayout,
  resolveViewerDeckSlide,
} from '../src/loaders/bookDeckInView.ts'

function mountIframe(html, iframePath) {
  const dom = new JSDOM(html, {
    url: `https://tlda.example.test${iframePath}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  })
  const posted = []
  const fakeParent = { postMessage: msg => posted.push(msg) }
  dom.window.eval('var __setParent = function(p) { Object.defineProperty(window, "parent", { value: p, configurable: true }); };')
  dom.window.__setParent(fakeParent)
  return { parentDom: dom, posted, window: dom.window, document: dom.window.document }
}

test('Audit 8A: captureHold isolates the addressed .scroll-page so tall slides never paint over adjacent slide titles', async () => {
  const rawDeck = `<!doctype html><html><head><title>Deck</title></head><body class="reveal-viewport reveal-scroll">
    <div class="reveal"><div class="slides">
      <div class="scroll-page" id="sp-0"><div class="scroll-page-sticky"><div class="scroll-page-content">
        <section id="conditional-probability" class="slide level2"><h2>Conditional Probability and Expectation</h2><div id="tall-proof">Tall proof</div></section>
      </div></div></div>
      <div class="scroll-page" id="sp-1"><div class="scroll-page-sticky"><div class="scroll-page-content">
        <section id="two-things-to-distinguish" class="slide level2"><h2>Two Things to Distinguish</h2><p>Body</p></section>
      </div></div></div>
    </div></div>
  </body></html>`

  const html = injectSlidesBridge(rawDeck)
  const { parentDom, posted, window, document } = mountIframe(
    html,
    '/docs/proj/decks/d.html?_tldaDeck=1&view=scroll&_tldaCapture=1&_tldaShape=shape:cap',
  )
  try {
    const s0 = document.getElementById('conditional-probability')
    const s1 = document.getElementById('two-things-to-distinguish')
    const tallProof = document.getElementById('tall-proof')
    const sp0 = document.getElementById('sp-0')
    const sp1 = document.getElementById('sp-1')

    Object.defineProperty(s0, 'offsetWidth', { value: 1290, configurable: true })
    Object.defineProperty(s0, 'scrollWidth', { value: 1290, configurable: true })
    Object.defineProperty(s0, 'offsetHeight', { value: 1000, configurable: true })
    Object.defineProperty(s0, 'scrollHeight', { value: 1450, configurable: true })
    s0.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1290, bottom: 1000, width: 1290, height: 1000 })
    tallProof.getBoundingClientRect = () => ({ left: 40, top: 200, right: 1200, bottom: 1450, width: 1160, height: 1250 })

    Object.defineProperty(s1, 'offsetWidth', { value: 1290, configurable: true })
    Object.defineProperty(s1, 'scrollWidth', { value: 1290, configurable: true })
    Object.defineProperty(s1, 'offsetHeight', { value: 1000, configurable: true })
    Object.defineProperty(s1, 'scrollHeight', { value: 620, configurable: true })
    s1.getBoundingClientRect = () => ({ left: 0, top: 1000, right: 1290, bottom: 2000, width: 1290, height: 1000 })

    let currentSlide = s0
    window.Reveal = {
      isReady: () => true,
      isScrollView: () => true,
      configure: () => {},
      getConfig: () => ({ width: 1290, height: 1000, scrollLayout: 'compact' }),
      getCurrentSlide: () => currentSlide,
      getIndices: sec => (sec === s1 ? { h: 1, v: 0 } : { h: 0, v: 0 }),
      getScale: () => 1,
      setCurrentScrollPage: sec => { currentSlide = sec },
      availableFragments: () => ({ prev: false, next: false }),
      on: () => {},
    }

    for (const script of document.querySelectorAll('script')) {
      window.eval(script.textContent)
    }

    // Wait for init() (scheduled at +50ms) to announce tlda-deck-extent and register message listeners.
    for (let i = 0; i < 30 && !posted.some(m => m?.type === 'tlda-deck-extent'); i++) {
      await new Promise(r => setTimeout(r, 20))
    }

    const waitForPost = async (reqId) => {
      for (let i = 0; i < 40; i++) {
        const found = posted.find(m => m?.type === 'tlda-fragment-state' && m.requestId === reqId)
        if (found) return found
        await new Promise(r => setTimeout(r, 20))
      }
      return null
    }

    window.dispatchEvent(new window.MessageEvent('message', {
      data: { type: 'tlda-fragment-goto', indexh: 0, indexv: 0, current: 0, requestId: 'req-0' },
    }))
    const state0 = await waitForPost('req-0')
    assert.ok(state0, 'expected tlda-fragment-state for Slide 0')
    assert.equal(state0.slideBox.h, 1450, 'tall slide capture box expands to full 1450px content height')
    assert.equal(sp0.getAttribute('data-tlda-capture-active'), '1')
    assert.equal(sp1.getAttribute('data-tlda-capture-active'), null)
    assert.equal(window.getComputedStyle(sp0).visibility, 'visible')
    assert.equal(window.getComputedStyle(sp1).visibility, 'hidden', 'next slide .scroll-page is hidden so its title cannot paint into Slide 0 overflow')

    currentSlide = s1
    window.dispatchEvent(new window.MessageEvent('message', {
      data: { type: 'tlda-fragment-goto', indexh: 1, indexv: 0, current: 0, requestId: 'req-1' },
    }))
    const state1 = await waitForPost('req-1')
    assert.ok(state1, 'expected tlda-fragment-state for Slide 1')

    assert.equal(sp0.getAttribute('data-tlda-capture-active'), null)
    assert.equal(sp1.getAttribute('data-tlda-capture-active'), '1')
    assert.equal(window.getComputedStyle(sp0).visibility, 'hidden', 'previous tall slide is hidden when capturing Slide 1')
    assert.equal(window.getComputedStyle(sp1).visibility, 'visible')
  } finally {
    parentDom.window.close()
  }
})

test('Audit 8B: standalone, publication, and capture pages define <name>_live_table and <name>_pairs while interactive embedded pages defer to attachCanvasMarksInput', () => {
  const raw = `<!doctype html><html><head><title>Chocolates</title></head><body>
    <div class="reveal"><div class="slides">
      <section id="chocolates" class="slide level2">
        <div class="canvas-marks" data-ojs-name="taster_po" data-mode="potential-outcomes" data-label-by="x" data-table="j:$i$ x:$J_i$ w:$W_i$ y:$Y_i$"></div>
      </section>
    </div></div>
  </body></html>`

  for (const [mode, html, url] of [
    ['standalone', injectSlidesBridge(raw), 'https://tlda.example.test/docs/p/decks/d.html'],
    ['publication', injectPublicationBridge(raw), 'https://qtm285.github.io/static/decks/d.html'],
  ]) {
    const dom = new JSDOM(html, { url, runScripts: 'outside-only' })
    try {
      const defs = new Map()
      dom.window.katex = { render: (tex, el) => { el.textContent = `katex(${tex})` } }
      dom.window._ojs = {
        ojsConnector: {
          mainModule: {
            redefine: () => { throw new Error('not defined') },
            variable: () => ({ define: (name, _deps, fn) => { defs.set(name, fn()) } }),
          },
        },
      }
      for (const script of dom.window.document.querySelectorAll('script')) {
        dom.window.eval(script.textContent)
      }
      assert.equal(defs.get('taster_po_marks'), null, mode)
      assert.deepEqual(Array.from(defs.get('taster_po_pairs')), [], mode)
      assert.equal(defs.get('taster_po_connected'), false, mode)
      const table = defs.get('taster_po_live_table')
      assert.ok(table && table.tagName === 'TABLE', `${mode}: live_table is a TABLE`)
      const headers = [...table.querySelectorAll('th')].map(th => th.textContent)
      assert.deepEqual(headers, ['katex(i)', 'katex(J_i)', 'katex(W_i)', 'katex(Y_i)'], mode)
    } finally {
      dom.window.close()
    }
  }

  // Embedded capture clone (_tldaCapture=1) also defines the fallback OJS variables.
  const cap = mountIframe(injectSlidesBridge(raw), '/docs/p/decks/d.html?_tldaDeck=1&_tldaCapture=1&_tldaShape=shape:cap')
  try {
    const capDefs = new Map()
    cap.window.katex = { render: (tex, el) => { el.textContent = `katex(${tex})` } }
    cap.window._ojs = {
      ojsConnector: {
        mainModule: {
          redefine: () => { throw new Error('not defined') },
          variable: () => ({ define: (name, _deps, fn) => { capDefs.set(name, fn()) } }),
        },
      },
    }
    for (const script of cap.document.querySelectorAll('script')) {
      cap.window.eval(script.textContent)
    }
    assert.equal(capDefs.get('taster_po_connected'), false, 'capture')
    assert.ok(capDefs.get('taster_po_live_table')?.tagName === 'TABLE', 'capture live_table')
  } finally {
    cap.parentDom.window.close()
  }

  // Positive control: inside an interactive HtmlPageShape, fallback must NOT define variables on mainModule.
  const interactive = mountIframe(injectSlidesBridge(raw), '/docs/p/decks/d.html?_tldaDeck=1&_tldaShape=shape:main')
  try {
    const interactiveDefs = new Map()
    interactive.window._ojs = {
      ojsConnector: {
        mainModule: {
          redefine: () => { throw new Error('not defined') },
          variable: () => ({ define: (name, _deps, fn) => { interactiveDefs.set(name, fn()) } }),
        },
      },
    }
    for (const script of interactive.document.querySelectorAll('script')) {
      interactive.window.eval(script.textContent)
    }
    assert.equal(interactiveDefs.size, 0, 'interactive HtmlPageShape leaves OJS variables to attachCanvasMarksInput')
  } finally {
    interactive.parentDom.window.close()
  }
})

test('Audit 8C: resolveViewerDeckSlide and formatViewingHint report slide number, title, and #id across horizontal, Writing vertical, and multi-page book decks', () => {
  const slides = Array.from({ length: 20 }, (_, i) => ({
    index: i,
    indexh: i,
    indexv: 0,
    title: i === 17 ? 'Identification in Michigan' : `Slide ${i + 1}`,
    id: i === 17 ? 'identification-in-michigan' : `slide-${i + 1}`,
  }))
  const horiz = deckLayout(slides, { width: 1290, height: 1000 })
  const vert = deckLayout(slides, { width: 1290, height: 1000, mode: 'vertical', gap: 1 })
  const shapes = new Map([
    ['shape:deck', { id: 'shape:deck', type: 'html-page', parentId: 'page:main', x: 0, y: 0, props: { w: horiz.stripWidth, h: horiz.stripHeight } }],
    ['shape:deck-writing', {
      id: 'shape:deck-writing',
      type: 'html-page',
      parentId: 'page:main',
      x: -3870,
      y: 0,
      props: { w: vert.stripWidth, h: vert.stripHeight },
      meta: { managedKind: 'deck-writing', canonicalDeckShapeId: 'shape:deck' },
    }],
  ])

  const standaloneDoc = {
    pages: [{ shapeId: 'shape:deck', bounds: { x: 0, y: 0, w: horiz.stripWidth, h: horiz.stripHeight }, source: { file: 'decks/ordinary.qmd' } }],
    deckLayout: horiz,
    slideInfo: [{ file: 'decks/ordinary.html', width: 1290, height: 1000, slides, source: { file: 'decks/ordinary.qmd' } }],
  }

  const targetRect = vert.rects[17]
  const writingViewport = {
    minX: -3870 + 1500,
    maxX: -3870 + 2900,
    minY: targetRect.y - 100,
    maxY: targetRect.y + 1100,
  }
  const writingHit = resolveViewerDeckSlide(standaloneDoc, writingViewport, {
    currentPageId: 'page:main',
    getShape: id => shapes.get(id),
  })
  assert.ok(writingHit)
  assert.equal(writingHit.pageNumber, 1)
  assert.equal(writingHit.sourceFile, 'decks/ordinary.qmd')
  assert.equal(writingHit.slide.index, 17)
  assert.equal(writingHit.slide.id, 'identification-in-michigan')
  assert.equal(writingHit.slide.title, 'Identification in Michigan')

  const grownSlides = slides.map((s, i) => (i === 5 ? { ...s, measuredHeight: 1800 } : s))
  const grownVert = deckLayout(grownSlides, { width: 1290, height: 1000, mode: 'vertical', gap: 1 })
  recordLiveDeckLayout('shape:deck-writing', grownVert)
  shapes.set('shape:deck-writing', {
    ...shapes.get('shape:deck-writing'),
    props: { w: grownVert.stripWidth, h: grownVert.stripHeight },
  })
  try {
    const grownRect18 = grownVert.rects[17]
    const grownHit = resolveViewerDeckSlide(standaloneDoc, {
      minX: -3870,
      maxX: -2580,
      minY: grownRect18.y,
      maxY: grownRect18.y + 1000,
    }, {
      currentPageId: 'page:main',
      getShape: id => shapes.get(id),
    })
    assert.ok(grownHit)
    assert.equal(grownHit.slide.index, 17)
  } finally {
    clearLiveDeckLayout('shape:deck-writing')
  }

  const bookDoc = {
    pages: [
      { shapeId: 'shape:p1', bounds: { x: 0, y: 0, w: 900, h: 1200 }, meta: { materializedFile: 'chapters/ch1.html' } },
      { shapeId: 'shape:p2', bounds: { x: 0, y: 1400, w: 900, h: 1200 }, meta: { materializedFile: 'chapters/ch2.html' } },
      { shapeId: 'shape:book-deck', bounds: { x: 0, y: 3000, w: horiz.stripWidth, h: horiz.stripHeight }, meta: { materializedFile: 'decks/ordinary.html' }, source: { file: 'decks/ordinary.qmd' } },
      { shapeId: 'shape:p4', bounds: { x: 0, y: 5000, w: 900, h: 1200 }, meta: { materializedFile: 'chapters/ch3.html' } },
    ],
    slideInfo: [{ file: 'decks/ordinary.html', width: 1290, height: 1000, slides, source: { file: 'decks/ordinary.qmd' } }],
  }
  const hRect18 = horiz.rects[17]
  const bookHit = resolveViewerDeckSlide(bookDoc, {
    minX: hRect18.x,
    maxX: hRect18.x + 1290,
    minY: 3000,
    maxY: 4000,
  })
  assert.ok(bookHit)
  assert.equal(bookHit.pageNumber, 3)
  assert.equal(bookHit.slide.index, 17)
  assert.equal(bookHit.slide.id, 'identification-in-michigan')

  const ctx = {
    doc: 'ordinary-sampling-ii-nov17',
    version: 'a1b2c3d',
    slide: { n: 18, h: 17, v: 0, title: 'Identification in Michigan', id: 'identification-in-michigan' },
  }
  assert.equal(
    formatViewingHint(ctx),
    ' [viewing ordinary-sampling-ii-nov17@a1b2c3d slide 18 "Identification in Michigan" (#identification-in-michigan)]',
  )
  assert.equal(
    formatViewingHint(ctx, { terse: true }),
    ' [viewing ordinary-sampling-ii-nov17@a1b2c3d s18#identification-in-michigan]',
  )
})

test('Audit 6B: dereferenced bare chat# references wear visible plain-link styling and dereference inside hover previews', () => {
  const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
  const dom = new JSDOM(`<!doctype html><html><head><style>${css}</style></head><body>
    <div class="fleet-chat-shape">
      <p><span id="bare-chat" class="ref-chip" data-canonical-event-ref="chat#10617581" data-token="chat#10617581">chat#10617581</span> fyi</p>
      <p><span id="plain-unlinked" class="ref-chip">local-only</span></p>
    </div>
  </body></html>`)
  const bareStyle = dom.window.getComputedStyle(dom.window.document.getElementById('bare-chat'))
  const plainStyle = dom.window.getComputedStyle(dom.window.document.getElementById('plain-unlinked'))
  assert.equal(bareStyle.cursor, 'pointer')
  assert.match(bareStyle.textDecorationLine || bareStyle.textDecoration, /underline/)
  assert.notEqual(bareStyle.color, plainStyle.color, 'dereferenced chat# reference is visually distinct from unaddressed plain text')
  dom.window.close()

  const previewHtml = renderReferencePreview(
    { id: 10617838, _dbId: 10617838, type: 'chat', from: 'fleet:skip', recipients: ['fleet:4cf25ea9'], text: 'chat#10617581 fyi', timestamp: '2026-11-18T23:14:28.000Z' },
    {
      viewerIsHuman: true,
      agentLabel: id => id,
      getNickClass: () => 'nick-human',
      isHumanId: id => id === 'fleet:skip',
      getAgents: () => [{ id: 'fleet:skip', friendly_name: 'skip', human: true }],
      getTasks: () => [],
      renderMarkdown: s => `<p>${s}</p>`,
    },
  )
  assert.match(previewHtml, /data-canonical-event-ref="chat#10617581"/)
})
