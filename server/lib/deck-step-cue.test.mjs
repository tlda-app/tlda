import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import {
  DECK_STEP_CUE_RUNTIME_JS,
  STEP_CUE_CSS,
  enrichDeckExtentSlide,
  extractDeckSlideOutline,
  findAssociatedFragment,
  initStepCues,
  installDeckStepCues,
  syncStepCues,
} from './deck-step-cue.mjs'
import { injectPublicationBridge, injectSlidesBridge } from './html-injector.mjs'

function makeRevealStub() {
  const listeners = new Map()
  let nextCalls = 0
  return {
    get nextCalls() {
      return nextCalls
    },
    next() {
      nextCalls++
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    emit(event, payload = {}) {
      for (const fn of listeners.get(event) || []) fn(payload)
    },
  }
}

test('explicit-only .step-cue renders subtle › when empty and › Label when explicit, never auto-filling from fragment or slide title', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div class="reveal"><div class="slides">
      <section>
        <h2>Estimator Properties</h2>
        <p>First bullet<span class="step-cue"></span></p>
        <div class="fragment" data-fragment-title="Simulation">First fragment content</div>
        <p>Second bullet<span class="step-cue">Simulation</span></p>
        <div class="fragment" data-fragment-title="Proof">Second fragment content</div>
      </section>
      <section>
        <h2>Next Slide Title</h2>
      </section>
    </div></div>
  </body></html>`)
  const { document } = dom.window
  const reveal = makeRevealStub()
  installDeckStepCues(document, reveal)

  const cues = document.querySelectorAll('.step-cue')
  assert.equal(cues.length, 2)

  // Empty []{.step-cue} is a margin cue: nothing in the text, and a bare '›'
  // label off the slide, even though the next fragment has data-fragment-title="Simulation"
  assert.equal(cues[0].textContent, '')
  assert.equal(cues[0].getAttribute('data-step-cue-margin'), '1')
  assert.equal(cues[0].getAttribute('data-step-cue-explicit'), '')

  // Explicit [Simulation]{.step-cue} renders '› Simulation'
  assert.equal(cues[1].textContent, '› Simulation')
  assert.equal(cues[1].getAttribute('data-step-cue-explicit'), 'Simulation')
  const label1 = cues[1].querySelector('.step-cue-label')
  assert.ok(label1)
  assert.equal(label1.textContent, '› Simulation')

  // Re-running initStepCues is idempotent and does not double '›'
  initStepCues(document, reveal)
  assert.equal(cues[0].textContent, '')
  assert.equal(cues[1].textContent, '› Simulation')
})

test('cue forms: [words]{.step-cue data-label} keeps its words inline, a cue without words is a margin cue, the old [Label]{.step-cue} keeps its inline marker', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div class="reveal"><div class="slides">
      <section>
        <h2>Then we <span class="step-cue" data-label="Make the calls">decide.</span></h2>
        <p>Now we make the <span class="step-cue" data-label="Make the calls"><em>calls.</em></span> And more.</p>
        <div class="fragment">First</div>
        <p>Label only<span class="step-cue" data-label="Draw again"></span></p>
        <div class="fragment">Second</div>
        <p>Bare<span class="step-cue"></span></p>
        <div class="fragment">Third</div>
        <p>Old form<span class="step-cue">Flip coins</span></p>
        <div class="fragment">Fourth</div>
      </section>
    </div></div>
  </body></html>`)
  const { document } = dom.window
  const slide = document.querySelector('section')
  assert.equal(extractDeckSlideOutline(slide, 0).title, 'Then we decide.')
  const reveal = makeRevealStub()
  installDeckStepCues(document, reveal)
  const paragraphs = slide.querySelectorAll('p')
  const cues = slide.querySelectorAll('.step-cue')
  // 1. The words stay where they were, as ordinary inline text: the cue is
  // an inline span around them with nothing else inside.
  assert.equal(paragraphs[0].innerHTML.replace(/ data-[a-z-]+="[^"]*"/g, ''), 'Now we make the <span class="step-cue"><em>calls.</em></span> And more.')
  assert.equal(paragraphs[0].textContent, 'Now we make the calls. And more.')
  assert.equal(cues[1].getAttribute('data-step-cue-margin'), '1')
  assert.equal(cues[1].getAttribute('data-step-cue-words'), '1')
  assert.equal(dom.window.getComputedStyle(cues[1]).display, 'inline')
  // 2 and 3. No words: a margin cue, empty on the slide, with or without a label.
  for (const cue of [cues[2], cues[3]]) {
    assert.equal(cue.getAttribute('data-step-cue-margin'), '1')
    assert.equal(cue.textContent, '')
  }
  assert.equal(cues[2].getAttribute('data-step-cue-explicit'), 'Draw again')
  assert.equal(cues[3].getAttribute('data-step-cue-explicit'), '')
  // The older form is unchanged: its words are its inline label.
  assert.equal(cues[4].hasAttribute('data-step-cue-margin'), false)
  assert.equal(cues[4].textContent, '› Flip coins')
  // Click and hide stay the cue's: each steps to the fragment after it.
  assert.deepEqual([...cues].slice(1).map(cue => cue.getAttribute('data-cue-step')), ['1', '2', '3', '4'])
  // The outline keeps a labelled cue's words, before and after the runtime.
  assert.equal(extractDeckSlideOutline(slide, 0).title, 'Then we decide.')
  initStepCues(document, reveal)
  assert.equal(paragraphs[0].textContent, 'Now we make the calls. And more.')
})

test('margin labels sit in one column off the slide to the right, stacked by line; arrows sit under the cued words and turn once reached', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div class="reveal"><div class="slides">
      <section>
        <p id="p1">We <span id="a" class="step-cue" data-label="sample">take</span> some and <span id="b" class="step-cue" data-label="rerun">rerun</span> it.</p>
        <p id="p2">Then <span id="c" class="step-cue"></span></p>
        <div class="fragment">one</div>
        <div class="fragment">two</div>
        <div class="fragment">three</div>
      </section>
    </div></div>
  </body></html>`)
  const { document } = dom.window
  const section = document.querySelector('section')
  // A 1290-wide slide drawn at half size, 300 wide of content overflow.
  const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height })
  let contentWidth = 1290, contentHeight = 700
  Object.defineProperty(section, 'offsetWidth', { value: 1290 })
  Object.defineProperty(section, 'scrollWidth', { get: () => contentWidth })
  Object.defineProperty(section, 'scrollHeight', { get: () => contentHeight })
  section.getBoundingClientRect = () => box(100, 50, 645, 350)
  // Cue a and b share a line (y 60..70 on screen = 20..40 on the slide); c is below.
  const lineOf = { a: [box(130, 60, 20, 10)], b: [box(200, 60, 25, 10)], c: [box(140, 90, 0, 10)] }
  for (const id of Object.keys(lineOf)) document.getElementById(id).getClientRects = () => lineOf[id]
  const reveal = makeRevealStub()
  installDeckStepCues(document, reveal)
  const label = id => document.getElementById(id).__tldaMarginLabel
  const size = 16 * 0.72
  // One column, just past the slide's edge, whatever the line.
  for (const id of ['a', 'b', 'c']) assert.equal(label(id).style.left, Math.round(1290 + 16 * 0.5) + 'px', id)
  assert.equal(label('a').textContent, '› sample')
  assert.equal(label('c').textContent, '›')
  // Beside its line; a second label on the same line stacks 4px below the first.
  const topA = parseInt(label('a').style.top), topB = parseInt(label('b').style.top), topC = parseInt(label('c').style.top)
  assert.equal(topA, Math.round(20 + (20 - size) / 2))
  assert.equal(topB, Math.round(topA + size + 4))
  assert.equal(topC, Math.round(80 + (20 - size) / 2))
  // Labels live in the slide's own layer, never in the text.
  const layer = section.querySelector(':scope > .step-cue-layer')
  assert.ok(layer && layer.contains(label('a')))
  assert.equal(document.getElementById('p1').textContent, 'We take some and rerun it.')
  // An arrow pair under each cued word, none under a cue without words.
  const arrows = layer.querySelectorAll('.step-cue-under .quiet-arrow')
  assert.equal(arrows.length, 4)
  const shaft = layer.querySelector('.step-cue-under .arrow-fwd line')
  assert.equal(Number(shaft.getAttribute('x1')), 60)
  assert.equal(Number(shaft.getAttribute('y1')), Math.round((40 + 3.5) * 2) / 2)
  assert.equal(layer.querySelectorAll('.quiet-arrow.arrow-fwd.shown').length, 2, 'not reached: arrows point on')
  // Its step reached: the arrow turns back and the label is done.
  document.querySelectorAll('.fragment')[0].classList.add('visible')
  reveal.emit('fragmentshown')
  const a = document.getElementById('a')
  assert.equal(a.getAttribute('data-cue-satisfied'), 'true')
  assert.equal(label('a').getAttribute('data-cue-satisfied'), 'true')
  // All three cues come before the same first fragment, so both arrows turn.
  assert.equal(layer.querySelectorAll('.quiet-arrow.arrow-bwd.shown').length, 2)
  // A done margin cue keeps its words: only its label goes.
  assert.notEqual(dom.window.getComputedStyle(a).opacity, '0')
  // A step that moves the text moves the arrow and label with it.
  lineOf.a = [box(130, 120, 20, 10)]
  reveal.emit('fragmentshown')
  assert.ok(parseInt(label('a').style.top) > 100, 'label follows its line')
  const arrowOfA = [...layer.querySelectorAll('.step-cue-under .arrow-bwd line')].find(line => Number(line.getAttribute('x2')) === 100)
  assert.equal(Number(arrowOfA.getAttribute('y1')), Math.round((160 + 3.5) * 2) / 2, 'arrow follows its line')
  // A label click is its cue's click.
  let clicked = 0
  document.getElementById('b').addEventListener('click', () => clicked++)
  label('b').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  assert.equal(clicked, 1)
  // The canvas asks for a label's place and gets its cue's.
  assert.deepEqual(dom.window.__tldaStepCueTarget(label('b')), dom.window.__tldaStepCueTarget(document.getElementById('b')))
  // Overflowing content moves the column out past it.
  contentWidth = 1500
  contentHeight = 720
  reveal.emit('slidechanged')
  assert.equal(label('a').style.left, Math.round(1500 + 16 * 0.5) + 'px')
})

test('zero-layout-width CSS anchors .step-cue at width: 0 with overflowing nowrap label and print hiding', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div class="reveal"><div class="slides">
      <section>
        <p>Line ending with cue<span class="step-cue">Simulation</span></p>
        <div class="fragment">Frag</div>
      </section>
    </div></div>
  </body></html>`)
  const { document, getComputedStyle } = dom.window
  installDeckStepCues(document, makeRevealStub())

  const styleEl = document.getElementById('tlda-step-cue-style')
  assert.ok(styleEl, 'injects #tlda-step-cue-style')
  assert.equal(styleEl.textContent, STEP_CUE_CSS)

  const cue = document.querySelector('.step-cue')
  const label = cue.querySelector('.step-cue-label')
  const cueStyle = getComputedStyle(cue)
  const labelStyle = getComputedStyle(label)

  assert.equal(cueStyle.display, 'inline-block')
  assert.ok(cueStyle.width === '0px' || cueStyle.width === '0')
  assert.ok(cueStyle.maxWidth === '0px' || cueStyle.maxWidth === '0')
  assert.equal(cueStyle.overflow, 'visible')
  assert.equal(cueStyle.whiteSpace, 'nowrap')
  assert.equal(cueStyle.verticalAlign, 'baseline')

  assert.equal(labelStyle.display, 'inline-block')
  assert.equal(labelStyle.paddingLeft, '0.35em')
  assert.equal(labelStyle.whiteSpace, 'nowrap')
  assert.equal(labelStyle.pointerEvents, 'auto')

  assert.match(STEP_CUE_CSS, /@media print[\s\S]*display:\s*none\s*!important/)
  assert.match(STEP_CUE_CSS, /\.print-pdf\s+\.step-cue[\s\S]*display:\s*none\s*!important/)
})

test('clicking .step-cue or its inner label calls Reveal.next() and stops propagation; satisfied cues ignore clicks', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <div class="reveal"><div class="slides">
      <section id="slide-1">
        <p id="parent-p">Text<span class="step-cue">Simulation</span></p>
        <div class="fragment" id="frag-1">Hidden step</div>
        <p>End of slide<span class="step-cue" id="slide-end-cue"></span></p>
      </section>
    </div></div>
  </body></html>`)
  const { document, MouseEvent } = dom.window
  const reveal = makeRevealStub()
  installDeckStepCues(document, reveal)

  let parentClicks = 0
  document.getElementById('parent-p').addEventListener('click', () => {
    parentClicks++
  })

  const cue = document.querySelector('.step-cue')
  const label = cue.querySelector('.step-cue-label')
  const frag1 = document.getElementById('frag-1')
  const endCue = document.getElementById('slide-end-cue')

  assert.equal(findAssociatedFragment(cue), frag1)
  assert.equal(findAssociatedFragment(endCue), null, 'cue with no following fragment on slide has null associated fragment')

  // Click inner overflowing label -> calls Reveal.next() and stops propagation to #parent-p
  label.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  assert.equal(reveal.nextCalls, 1)
  assert.equal(parentClicks, 0, 'click propagation stopped at .step-cue')

  // Simulate fragment becoming visible -> cue becomes satisfied
  frag1.classList.add('visible')
  reveal.emit('fragmentshown')
  assert.equal(cue.getAttribute('data-cue-satisfied'), 'true')
  assert.equal(endCue.getAttribute('data-cue-satisfied'), null, 'next-slide cue without following fragment stays visible')

  const satisfiedStyle = dom.window.getComputedStyle(cue)
  assert.equal(satisfiedStyle.opacity, '0')
  assert.equal(satisfiedStyle.pointerEvents, 'none')

  // Clicking a satisfied cue does not advance Reveal
  label.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  assert.equal(reveal.nextCalls, 1)

  // Stepping back (fragmenthidden) restores the cue
  frag1.classList.remove('visible')
  reveal.emit('fragmenthidden')
  assert.equal(cue.getAttribute('data-cue-satisfied'), null)
  label.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  assert.equal(reveal.nextCalls, 2)
})

test('a .step-cue nested inside a .fragment pairs with the NEXT .fragment in document order, not its own container', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <section>
      <div class="fragment" id="f1">Step 1 <span class="step-cue" id="cue-in-f1">Step 2</span></div>
      <div class="fragment" id="f2">Step 2 body</div>
    </section>
  </body></html>`)
  const { document } = dom.window
  const reveal = makeRevealStub()
  installDeckStepCues(document, reveal)

  const cue = document.getElementById('cue-in-f1')
  const f1 = document.getElementById('f1')
  const f2 = document.getElementById('f2')

  assert.equal(findAssociatedFragment(cue), f2)
  f1.classList.add('visible')
  syncStepCues(document)
  assert.equal(cue.getAttribute('data-cue-satisfied'), null, 'still visible when f1 is shown and f2 is not yet shown')

  f2.classList.add('visible')
  syncStepCues(document)
  assert.equal(cue.getAttribute('data-cue-satisfied'), 'true', 'satisfied once f2 is shown')
})

test('extractDeckSlideOutline extracts clean title, section-divider flag, and grouped fragment steps', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <section id="title-slide" class="quarto-title-block center">
      <h1>Course Title <span class="step-cue">Skip</span></h1>
    </section>
    <section id="sec-intro" class="title-slide slide level1 center">
      <h1>1. Identification <span class="katex"><span class="katex-mathml">X_i</span><span class="katex-html">X_i</span></span></h1>
    </section>
    <section id="slide-sim" class="slide level2">
      <h2>Monte Carlo   Study <span class="step-cue">Simulation</span> <mjx-assistive-mml>hidden math</mjx-assistive-mml></h2>
      <div class="fragment" data-fragment-index="0" data-fragment-title="Setup">Part A</div>
      <div class="fragment" data-fragment-index="0">Part B same step</div>
      <div class="fragment" fragment-title="Simulation">Unindexed step 2</div>
      <div class="fragment">Unindexed untitled step 3</div>
    </section>
    <section id="slide-titleless" class="slide level2">
      <p>No heading on this slide</p>
    </section>
  </body></html>`)
  const { document } = dom.window
  const sections = document.querySelectorAll('section')

  // Slide 0: deck title slide (index 0 -> isSection MUST be false even with h1)
  const s0 = extractDeckSlideOutline(sections[0], 0)
  assert.deepEqual(s0, {
    title: 'Course Title',
    isSection: false,
    fragments: [],
  })

  // Slide 1: # section divider (index > 0, .title-slide and h1 without h2 -> isSection: true, strips .katex-mathml)
  const s1 = extractDeckSlideOutline(sections[1], 1)
  assert.deepEqual(s1, {
    title: '1. Identification X_i',
    isSection: true,
    fragments: [],
  })

  // Slide 2: regular h2 slide with grouped fragments
  const entry2 = enrichDeckExtentSlide({ index: 2, indexh: 1, indexv: 1 }, sections[2], 2)
  assert.equal(entry2.title, 'Monte Carlo Study')
  assert.equal(entry2.isSection, false)
  assert.deepEqual(entry2.fragments, [
    { step: 1, title: 'Setup' },
    { step: 2, title: 'Simulation' },
    { step: 3, title: null },
  ])

  // Slide 3: titleless slide
  const s3 = extractDeckSlideOutline(sections[3], 3)
  assert.deepEqual(s3, {
    title: '',
    isSection: false,
    fragments: [],
  })
})

test('DECK_STEP_CUE_RUNTIME_JS executes cleanly in a browser VM context', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>
    <section><h2>VM Slide<span class="step-cue">Next</span></h2><div class="fragment" data-fragment-title="Plot">P</div></section>
  </body></html>`)
  const reveal = makeRevealStub()
  const context = {
    window: dom.window,
    document: dom.window.document,
    Reveal: reveal,
  }
  runInNewContext(DECK_STEP_CUE_RUNTIME_JS, context)
  context.installDeckStepCues(dom.window.document, reveal)

  const slide = dom.window.document.querySelector('section')
  const outline = JSON.parse(JSON.stringify(context.extractDeckSlideOutline(slide, 0)))
  assert.equal(outline.title, 'VM Slide')
  assert.deepEqual(outline.fragments, [{ step: 1, title: 'Plot' }])

  const cue = dom.window.document.querySelector('.step-cue')
  assert.equal(cue.textContent, '› Next')
  dom.window.close()
})

test('injectSlidesBridge and injectPublicationBridge wire step-cue head CSS, installDeckStepCues, and enrichDeckExtentSlide end-to-end', async () => {
  const sampleHtml = `<!doctype html><html><head><title>Deck</title></head><body class="reveal-viewport">
    <div class="reveal"><div class="slides">
      <div class="scroll-page"><section class="slide present" id="title-slide"><h1>Deck Title</h1></section></div>
      <div class="scroll-page"><section class="slide title-slide" id="sec-1"><h1>1. Section</h1></section></div>
      <div class="scroll-page"><section class="slide" id="slide-2">
        <h2>Slide Title<span class="step-cue"></span></h2>
        <p>Lead-in line<span class="step-cue">Simulation</span></p>
        <div class="fragment" data-fragment-title="Simulation">Simulated results</div>
      </section></div>
    </div></div>
  </body></html>`

  const bridged = injectSlidesBridge(sampleHtml)
  const pubBridged = injectPublicationBridge(sampleHtml)
  assert.match(bridged, /<style id="tlda-deck-step-cue-css">/)
  assert.match(pubBridged, /<style id="tlda-deck-step-cue-css">/)
  assert.match(bridged, /enrichDeckExtentSlide\(entry, el, i\)/)
  assert.match(bridged, /installDeckStepCues\(document, Reveal\)/)

  const dom = new JSDOM(bridged, {
    url: 'https://tlda.test/docs/demo/deck.html?_tldaDeck=1&_tldaShape=shape:deck-e2e',
    runScripts: 'dangerously',
  })
  try {
    const { window } = dom
    const { document } = window
    const posted = []
    Object.defineProperty(window, 'parent', {
      configurable: true,
      value: { postMessage: msg => posted.push(msg) },
    })

    const s0 = document.getElementById('title-slide')
    const s1 = document.getElementById('sec-1')
    const s2 = document.getElementById('slide-2')
    const revealListeners = new Map()
    let nextCount = 0
    const slideCalls = []
    window.Reveal = {
      isReady: () => true,
      isScrollView: () => true,
      setCurrentScrollPage: () => {},
      configure: () => {},
      on(ev, fn) {
        if (!revealListeners.has(ev)) revealListeners.set(ev, [])
        revealListeners.get(ev).push(fn)
      },
      next() {
        nextCount++
      },
      getCurrentSlide: () => s2,
      getSlides: () => [s0, s1, s2],
      getIndices: slide => {
        if (slide === s0) return { h: 0, v: 0, f: -1 }
        if (slide === s1) return { h: 1, v: 0, f: -1 }
        return { h: 1, v: 1, f: -1 }
      },
      getSlide: (h, v) => (h === 0 ? s0 : v === 1 ? s2 : s1),
      loadSlide: () => {},
      slide: (h, v, f) => { slideCalls.push([h, v, f]) },
      navigateFragment: () => {},
      availableFragments: () => ({ prev: false, next: true }),
      getConfig: () => ({ view: 'scroll', width: 960, height: 700 }),
      getScale: () => 1,
    }

    await new Promise(resolve => setTimeout(resolve, 80))

    // Verify .step-cue spans were decorated by installDeckStepCues
    const cues = document.querySelectorAll('.step-cue')
    assert.equal(cues.length, 2)
    assert.equal(cues[0].getAttribute('data-step-cue-margin'), '1')
    assert.equal(cues[1].textContent, '› Simulation')

    // Clicking a cue goes to its own place: its slide at its fragment's step.
    cues[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
    assert.deepEqual(slideCalls, [[1, 1, 0]])
    assert.equal(nextCount, 0)

    // Verify fragmentshown satisfies the associated cues
    const frag = s2.querySelector('.fragment')
    frag.classList.add('visible')
    for (const fn of revealListeners.get('fragmentshown') || []) fn({ fragment: frag })
    assert.equal(cues[0].getAttribute('data-cue-satisfied'), 'true')
    assert.equal(cues[1].getAttribute('data-cue-satisfied'), 'true')

    // Verify tlda-deck-extent includes enriched outline metadata
    const extent = posted.find(m => m && m.type === 'tlda-deck-extent')
    assert.ok(extent, 'tlda-deck-extent was posted by injected SLIDES_BRIDGE_SCRIPT')
    const slides = JSON.parse(JSON.stringify(extent.slides))
    assert.equal(slides.length, 3)
    assert.deepEqual(
      slides.map(s => ({ title: s.title, isSection: s.isSection, fragments: s.fragments })),
      [
        { title: 'Deck Title', isSection: false, fragments: [] },
        { title: '1. Section', isSection: true, fragments: [] },
        { title: 'Slide Title', isSection: false, fragments: [{ step: 1, title: 'Simulation' }] },
      ],
    )
  } finally {
    dom.window.close()
  }
})

// R80: a cue written after display math sits at the end of the equation's line.
// The KaTeX markup below is the shape Quarto's katex method renders into.
const katexDisplay = '<span class="math display"><span class="katex-display"><span class="katex">'
  + '<span class="katex-mathml">m</span><span class="katex-html" aria-hidden="true"><span class="base">E = mc^2</span></span>'
  + '</span></span></span>'

test('a cue after rendered display math moves into the equation line; text before the equation stays', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div class="reveal"><div class="slides">
    <section id="bare"><p>${katexDisplay} <span class="step-cue">Next</span></p><div class="fragment">f</div></section>
    <section id="lead"><p>Thus ${katexDisplay} <span class="step-cue">Next</span></p><div class="fragment">g</div></section>
    <section id="inline"><p>Inline <span class="math inline">x</span> <span class="step-cue">Next</span></p></section>
  </div></div></body></html>`)
  const doc = dom.window.document
  initStepCues(doc, makeRevealStub())
  for (const id of ['bare', 'lead']) {
    const cue = doc.querySelector(`#${id} .step-cue`)
    assert.equal(cue.parentElement.className, 'katex-html', `${id}: cue sits in the equation's line`)
    assert.equal(cue.previousElementSibling.className, 'base', `${id}: after the equation's last box`)
    assert.equal(cue.getAttribute('data-step-cue-placed'), 'display-math')
    assert.equal(findAssociatedFragment(cue), doc.querySelector(`#${id} .fragment`), `${id}: still steps the fragment after it`)
  }
  const lead = doc.querySelector('#lead p')
  assert.equal(lead.firstChild.nodeType, 3)
  assert.equal(lead.firstChild.textContent.trim(), 'Thus', 'text before the equation is untouched')
  assert.equal(doc.querySelector('#inline .step-cue').parentElement.tagName, 'P', 'a cue after inline math stays put')
  // Idempotent across syncs.
  initStepCues(doc, makeRevealStub())
  assert.equal(doc.querySelectorAll('#bare .katex-html .step-cue').length, 1)
})

test('a cue after display math that has not rendered yet waits for a later sync', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div class="reveal"><div class="slides">
    <section><p><span class="math display">E = mc^2</span> <span class="step-cue">Next</span></p></section>
  </div></div></body></html>`)
  const doc = dom.window.document
  initStepCues(doc, makeRevealStub())
  const cue = doc.querySelector('.step-cue')
  assert.equal(cue.parentElement.tagName, 'P')
  assert.equal(cue.hasAttribute('data-step-cue-placed'), false)
  // KaTeX renders into the span; the next sync places the cue.
  doc.querySelector('.math.display').innerHTML = katexDisplay.replace(/^<span class="math display">|<\/span>$/g, '')
  initStepCues(doc, makeRevealStub())
  assert.equal(cue.parentElement.className, 'katex-html')
})

test('single-step steps="0" renders no 1/1 position badge and marks satisfied once reached, while multi-step steps="1-2" still cycles with badge', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div class="reveal"><div class="slides">
    <section>
      <div class="r-stack">
        <div class="fragment" data-fragment-index="0">Plot step 1</div>
        <div class="fragment" data-fragment-index="1">Plot step 2</div>
        <div class="fragment" data-fragment-index="2">Plot step 3</div>
      </div>
      <p>Upper plot: <span id="single" class="step-cue" data-steps="0">Draw a sample</span></p>
      <p>Lower cycle: <span id="multi" class="step-cue" data-steps="1-2">Next view</span></p>
      <div class="fragment" data-fragment-index="1">Later note</div>
    </section>
  </div></div></body></html>`)
  try {
    const doc = dom.window.document
    const slides = []
    const reveal = {
      ...makeRevealStub(),
      getIndices: () => ({ h: 0, v: 0, f: -1 }),
      slide: (...args) => slides.push(args),
    }
    const single = doc.getElementById('single')
    const multi = doc.getElementById('multi')
    const frags = Array.from(doc.querySelectorAll('.fragment'))

    initStepCues(doc, reveal)
    assert.equal(single.querySelector('.step-cue-position'), null, 'steps="0" must not render a 1/1 badge')
    assert.equal(single.getAttribute('data-cue-step'), '1')
    assert.equal(single.getAttribute('data-cue-satisfied'), null)
    assert.ok(multi.querySelector('.step-cue-position'), 'multi-step cue keeps .step-cue-position')

    // Click single-step cue before step 1 is shown: jumps to fragment index 0.
    single.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    assert.deepEqual(slides, [[0, 0, 0]])

    // Mark step 1 visible -> single-step cue becomes satisfied, still no 1/1 badge.
    frags[0].classList.add('visible')
    initStepCues(doc, reveal)
    assert.equal(single.getAttribute('data-cue-satisfied'), 'true')
    assert.equal(single.querySelector('.step-cue-position'), null)

    // Clicking satisfied single-step cue is now a no-op.
    single.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    assert.equal(slides.length, 1)

    // Mark step 2 visible -> multi-step cue shows 1/2 and stays unsatisfied (cycles).
    frags[1].classList.add('visible')
    initStepCues(doc, reveal)
    assert.equal(multi.getAttribute('data-cue-satisfied'), null)
    assert.equal(multi.querySelector('.step-cue-position').textContent, '1/2')
  } finally {
    dom.window.close()
  }
})

test('cue steps are numbered as chapters number them: k is the state once fragment step k shows, 0 the first click, -1 the slide before any', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div class="reveal"><div class="slides">
    <section>
      <div class="r-stack">
        <div class="fragment" data-fragment-index="0">one</div>
        <div class="fragment" data-fragment-index="1">two</div>
        <div class="fragment" data-fragment-index="2">three</div>
        <div class="fragment" data-fragment-index="3">four</div>
      </div>
      <p><span id="first" class="step-cue" data-step="0" data-label="first">first</span>
        <span id="third" class="step-cue" data-step="2" data-label="third"></span>
        <span id="start" class="step-cue" data-step="-1" data-label="start"></span>
        <span id="cycle" class="step-cue" data-steps="-1,1,3" data-label="cycle"></span></p>
    </section>
  </div></div></body></html>`)
  try {
    const doc = dom.window.document
    const frags = [...doc.querySelectorAll('.fragment')]
    const moves = []
    const reveal = {
      ...makeRevealStub(),
      getIndices: () => ({ h: 0, v: 0 }),
      // Reveal shows every fragment up to f; f = -1 shows none.
      slide: (_h, _v, f) => { moves.push(f); frags.forEach((frag, i) => frag.classList.toggle('visible', i <= f)); initStepCues(doc, reveal) },
    }
    initStepCues(doc, reveal)
    const cue = id => doc.getElementById(id)
    const click = id => cue(id).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    // data-step="0" is the first click: Reveal fragment 0, the deck's click 1.
    assert.equal(cue('first').getAttribute('data-cue-step'), '1')
    assert.equal(cue('third').getAttribute('data-cue-step'), '3')
    click('third')
    assert.deepEqual(moves, [2])
    assert.equal(cue('third').getAttribute('data-cue-satisfied'), 'true')
    assert.equal(cue('first').getAttribute('data-cue-satisfied'), 'true', 'a one-step cue behind the slide is done')
    // -1 is the slide before any click; that cue shows only while the slide is past it.
    assert.equal(cue('start').getAttribute('data-cue-step'), '0')
    assert.equal(cue('start').hasAttribute('data-cue-satisfied'), false)
    click('start')
    assert.deepEqual(moves, [2, -1])
    assert.equal(cue('start').getAttribute('data-cue-satisfied'), 'true')
    assert.equal(cue('first').hasAttribute('data-cue-satisfied'), false)
    // A cycling cue with -1 in its list runs -1, 1, 3 and wraps back to the start.
    for (let i = 0; i < 3; i++) click('cycle')
    assert.deepEqual(moves.slice(2), [1, 3, -1])
    // The canvas asks the same runtime; the start is step 0, not "advance".
    installDeckStepCues(doc, reveal)
    frags[1].classList.add('visible'); frags[0].classList.add('visible')
    assert.equal(dom.window.__tldaStepCueTarget(cue('start')).step, 0)
  } finally {
    dom.window.close()
  }
})

test('a margin cue inside a fragment that is not shown has no label or arrow', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div class="reveal"><div class="slides"><section>
    <div class="r-stack">
      <p class="fragment current-visible" data-fragment-index="0">First <span id="x" class="step-cue" data-label="one">layer</span></p>
      <p class="fragment" data-fragment-index="1">Second <span id="y" class="step-cue" data-label="two">layer</span></p>
    </div>
  </section></div></div></body></html>`)
  const { document } = dom.window
  const section = document.querySelector('section')
  const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height })
  Object.defineProperty(section, 'offsetWidth', { value: 1000 })
  section.getBoundingClientRect = () => box(0, 0, 1000, 600)
  for (const id of ['x', 'y']) document.getElementById(id).getClientRects = () => [box(50, 50, 40, 20)]
  const reveal = makeRevealStub()
  installDeckStepCues(document, reveal)
  const x = document.getElementById('x'), y = document.getElementById('y')
  const arrowsShown = () => section.querySelectorAll('.quiet-arrow.shown').length
  assert.equal(x.__tldaMarginLabel.getAttribute('data-cue-offstage'), 'true')
  assert.equal(y.__tldaMarginLabel.getAttribute('data-cue-offstage'), 'true')
  assert.equal(arrowsShown(), 0)
  const [first, second] = document.querySelectorAll('.fragment')
  first.classList.add('visible', 'current-fragment')
  reveal.emit('fragmentshown')
  assert.equal(x.__tldaMarginLabel.hasAttribute('data-cue-offstage'), false)
  assert.equal(y.__tldaMarginLabel.getAttribute('data-cue-offstage'), 'true')
  assert.equal(arrowsShown(), 1)
  // The next layer replaces the first: a current-visible layer past its step is gone.
  first.classList.remove('current-fragment')
  second.classList.add('visible', 'current-fragment')
  reveal.emit('fragmentshown')
  assert.equal(x.__tldaMarginLabel.getAttribute('data-cue-offstage'), 'true')
  assert.equal(y.__tldaMarginLabel.hasAttribute('data-cue-offstage'), false)
})

test('a viewer who steps slides by hover steps a cue on entering its words or label; click is the default; a touch is never a hover', () => {
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div class="reveal"><div class="slides"><section>
    <p>We <span id="w" class="step-cue" data-label="sample">take</span> some.</p>
    <div class="fragment">one</div>
  </section></div></div></body></html>`)
  const { document } = dom.window
  const section = document.querySelector('section')
  const box = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height })
  Object.defineProperty(section, 'offsetWidth', { value: 1000 })
  section.getBoundingClientRect = () => box(0, 0, 1000, 600)
  document.getElementById('w').getClientRects = () => [box(50, 50, 40, 20)]
  const moves = []
  const reveal = { ...makeRevealStub(), getIndices: () => ({ h: 0, v: 0 }), slide: (h, v, f) => moves.push(f) }
  installDeckStepCues(document, reveal)
  const words = document.getElementById('w')
  const label = words.__tldaMarginLabel
  const enter = (el, pointerType) => el.dispatchEvent(new dom.window.PointerEvent('pointerenter', { pointerType }))
  // No setting on the page: a slide steps on click, so hovering does nothing.
  enter(words, 'mouse')
  enter(label, 'mouse')
  assert.deepEqual(moves, [])
  document.documentElement.setAttribute('data-cue-trigger', 'click')
  enter(words, 'mouse')
  assert.deepEqual(moves, [])
  // Hover: entering the words, or the label, steps to the cue's place.
  document.documentElement.setAttribute('data-cue-trigger', 'hover')
  enter(words, 'mouse')
  assert.deepEqual(moves, [0])
  enter(label, 'pen')
  assert.deepEqual(moves, [0, 0])
  // A touch has no hover: its tap is the click.
  enter(words, 'touch')
  assert.deepEqual(moves, [0, 0])
  // Clicking still steps.
  words.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  assert.deepEqual(moves, [0, 0, 0])
})
