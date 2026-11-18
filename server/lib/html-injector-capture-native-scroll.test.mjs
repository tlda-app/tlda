import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'

// Reveal is supplied by the document renderer, not an app dependency. Run these
// component controls against a retained served sourcemap with
// TLDA_TEST_REVEAL_SOURCE_MAP=/path/to/reveal.js.map node --test <this file>.
// No browser layout/snapping or served PNG acceptance is claimed by jsdom.
const mapPath = process.env.TLDA_TEST_REVEAL_SOURCE_MAP
const options = { skip: !mapPath && 'Requires the document renderer\'s Reveal sourcemap' }
const map = mapPath ? JSON.parse(readFileSync(mapPath, 'utf8')) : null
// A retained old injector may be selected for the behavior counterfactual.
const { injectSlidesBridge } = await import(process.env.TLDA_TEST_CAPTURE_INJECTOR || './html-injector.mjs')
const bridge = injectSlidesBridge('<html><head></head><body></body></html>')
function fn(name) {
  const start = bridge.indexOf('function ' + name + '(')
  if (start < 0 && ['nativeCaptureScroll', 'scrollCaptureToFragment'].includes(name)) return ''
  assert.ok(start >= 0, name)
  let depth = 0
  for (let i = bridge.indexOf('{', start); i < bridge.length; i++) {
    if (bridge[i] === '{') depth++
    if (bridge[i] === '}' && --depth === 0) return bridge.slice(start, i + 1)
  }
  assert.fail('Unclosed function ' + name)
}
function nativeClass(name, context) {
  const at = map.sources.indexOf('../js/controllers/' + name + '.js')
  assert.ok(at >= 0, 'Native controller ' + name)
  const source = map.sourcesContent[at].replace(/^import .*\n/gm, '')
    .replace('export default class ', 'globalThis.Controller = class ')
  const scope = vm.createContext(context)
  vm.runInContext(source, scope)
  return scope.Controller
}

function harness({ layout = 'full', capture = true, strip = false, autoAnimate = false } = {}) {
  const dom = new JSDOM('<body><div class="reveal"><div class="slides"></div></div></body>')
  const { document } = dom.window
  const viewport = document.body, wrapper = document.querySelector('.reveal'), slides = document.querySelector('.slides')
  const sections = []
  let physical
  for (let i = 0; i < 3; i++) {
    if (i !== 1 || !autoAnimate) {
      physical = document.createElement('div')
      physical.className = 'scroll-page'
      physical.innerHTML = '<div class="scroll-page-sticky"></div>'
      slides.appendChild(physical)
    }
    const content = document.createElement('div')
    content.className = 'scroll-page-content' + (i === 1 && autoAnimate ? ' scroll-auto-animate-page' : '')
    content.innerHTML = `<section id="s${i}" data-index-h="1" data-index-v="${i}"></section>`
    physical.firstChild.appendChild(content)
    const section = content.firstChild
    if (i !== 2) section.innerHTML = '<p class="fragment" data-fragment-index="0">a</p><p class="fragment" data-fragment-index="0">b</p><p class="fragment" data-fragment-index="1">c</p>'
    sections.push(section)
  }
  let current = sections[0], height = 1064
  const timers = [], ready = [], replies = []
  let holdMedia = false
  const config = { scrollLayout: layout, scrollProgress: 'auto', scrollSnap: 'mandatory', center: true, fragments: true }
  const Reveal = {
    getConfig: () => config, isScrollView: () => true,
    getViewportElement: () => viewport, getRevealElement: () => wrapper,
    getComputedSlideSize: () => ({ width: 1290, height: 1000 }), getScale: () => 1,
    getCurrentSlide: () => current,
    setCurrentScrollPage: section => { current = section },
    getIndices: section => ({ h: 1, v: sections.indexOf(section || current) }),
    backgrounds: { bubbleSlideContrastClassToElement() {} },
    slideContent: { load() {}, unload() {}, startEmbeddedContent() {}, stopEmbeddedContent() {} },
    announceStatus() {}, getStatusText() { return '' }, dispatchEvent() {},
    controls: { update() {} }, progress: { update() {} }, loadSlide() {},
  }
  const env = { document, window: dom.window, setTimeout: () => 0, clearTimeout() {},
    queryAll: (el, selector) => Array.from(el.querySelectorAll(selector)), extend: Object.assign }
  Reveal.fragments = new (nativeClass('fragments', env))(Reveal)
  Reveal.scroll = new (nativeClass('scrollview', env))(Reveal)
  Reveal.slide = (h, v) => Reveal.scroll.scrollToSlide(Reveal.scroll.getSlideByIndices(h, v))
  Reveal.availableFragments = () => Reveal.fragments.availableRoutes()
  Reveal.nextFragment = () => Reveal.fragments.next()
  Reveal.prevFragment = () => Reveal.fragments.prev()
  Reveal.scroll.active = true
  Object.defineProperty(viewport, 'offsetHeight', { get: () => height })
  viewport.scrollTo = ({ top, behavior }) => { assert.equal(behavior, 'instant'); viewport.scrollTop = top }
  // Supplied component geometry; native syncPages determines pages/padding.
  Object.defineProperty(viewport, 'scrollHeight', { get: () => Reveal.scroll.pages.reduce((sum, p) => sum + p.totalHeight, 0) })
  Reveal.scroll.syncPages()
  for (const section of sections) section.scrollIntoView = () => {
    const trigger = Reveal.scroll.getScrollTriggerBySlide(section)
    viewport.scrollTop = trigger.range[0] * viewport.scrollHeight
  }
  const ctx = { Reveal, document, deckHeld: null, deckLayoutStyle: strip ? {} : null,
    captureHold: capture, captureGotoSeq: 0, shapeId: 'clone',
    setTimeout: cb => { timers.push(cb); return 1 },
    requestAnimationFrame: cb => queueMicrotask(cb),
    promoteSlideLazyMedia() {},
    window: { parent: { postMessage: m => replies.push(m) } },
    loadSlidesNear() {}, reportSlideHeight() {},
    whenCurrentSlideImagesLoaded: (_limit, cb) => { if (holdMedia) ready.push(cb); else cb({ timedOut: false }) },
    reportFragmentState: requestId => replies.push({ requestId, slide: current.id, ...ctx.getVisibleFragmentCount() }),
  }
  vm.createContext(ctx)
  vm.runInContext(['nativeCaptureScroll', 'deckSectionOf', 'deckPageAtAddress', 'addressFragmentTarget', 'holdDeckAddress',
    'getVisibleFragmentCount', 'scrollCaptureToFragment', 'goToVisibleFragmentCount', 'scrollSlideForCapture',
    'reportMisaddressed', 'applyCaptureFragmentGoto', 'handleParentMessage'].map(fn).join('\n'), ctx)
  const snapshotStart = bridge.indexOf('tldaPrepareCaptureSnapshot = function(expected)')
  vm.runInContext(bridge.slice(snapshotStart, bridge.indexOf('// Bring in the images', snapshotStart)), ctx)
  const flush = () => { while (timers.length) timers.shift()() }
  const send = (type, v, count) => ctx.handleParentMessage({ data: { type, indexh: 1, indexv: v, current: count,
    requestId: `${type}-${v}-${count}`, ...(type === 'tlda-slide-goto' ? { scrollIntoView: true } : {}) } })
  return { dom, ctx, Reveal, sections, viewport, config, replies, timers, ready, flush, send,
    resize: h => { height = h; Reveal.scroll.syncPages() },
    sync: () => Reveal.scroll.syncScrollPosition(),
    layout: () => Reveal.scroll.layout(),
    holdMedia: () => { holdMedia = true },
    state: () => ({ slide: current.id, ...ctx.getVisibleFragmentCount() }) }
}

for (const autoAnimate of [false, true]) {
  test(`first/intermediate/final groups survive native sync and resize; shared auto-animate=${autoAnimate}`, options, () => {
    const h = harness({ autoAnimate })
    try {
      for (const height of [1064, 1238, 6000]) {
        h.resize(height)
        for (const v of [0, 1]) {
          h.send('tlda-slide-goto', v); h.flush()
          for (const count of [0, 1, 2, 1, 0]) {
            h.send('tlda-fragment-goto', v, count); h.flush()
            // Rebuilding triggers and then syncing is the native layout path
            // that can undo visibility selected independently of scrollTop.
            h.layout()
            assert.deepEqual(h.state(), { slide: `s${v}`, current: count, total: 2 })
            assert.equal(h.sections[v].querySelectorAll('.fragment.visible').length, count === 1 ? 2 : count === 2 ? 3 : 0)
            h.sync()
            assert.equal(h.state().current, count)
          }
        }
      }
      assert.ok(!h.replies.some(r => r.error))
      assert.equal(h.config.scrollProgress, 'auto')
      assert.equal(h.config.scrollSnap, 'mandatory')
    } finally { h.dom.window.close() }
  })
}

test('capture next/previous retain their group through the next native layout, including zero-fragment slides', options, () => {
  const h = harness({ autoAnimate: true })
  try {
    h.send('tlda-slide-goto', 1); h.flush()
    h.send('tlda-fragment-goto', 1, 0); h.flush()
    for (const [type, count] of [['next', 1], ['next', 2], ['prev', 1], ['prev', 0]]) {
      h.send(`tlda-fragment-${type}`, 1); h.flush(); h.layout()
      assert.deepEqual(h.state(), { slide: 's1', current: count, total: 2 })
    }
    h.send('tlda-slide-goto', 2); h.flush()
    h.send('tlda-fragment-goto', 2, 0); h.flush(); h.layout()
    assert.deepEqual(h.state(), { slide: 's2', current: 0, total: 0 })
    assert.ok(!h.replies.some(r => r.error))
  } finally { h.dom.window.close() }
})

test('capture acknowledgement waits for media and a newer address supersedes it', options, () => {
  const h = harness()
  try {
    h.send('tlda-slide-goto', 0); h.flush(); h.replies.length = 0
    h.holdMedia()
    h.send('tlda-fragment-goto', 0, 2); h.flush()
    assert.equal(h.replies.length, 0)
    h.send('tlda-fragment-goto', 1, 1); h.flush()
    h.ready.shift()({ timedOut: false })
    assert.equal(h.replies.length, 0, 'old media completion cannot acknowledge the new address')
    h.ready.shift()({ timedOut: false })
    assert.deepEqual(h.replies.map(r => [r.slide, r.current]), [['s1', 1]])
    h.layout()
    assert.deepEqual(h.state(), { slide: 's1', current: 1, total: 2 })
  } finally { h.dom.window.close() }
})

test('wrong-slide readiness is refused and invalid native mapping does not return success', options, () => {
  const h = harness()
  try {
    h.send('tlda-slide-goto', 0); h.flush(); h.replies.length = 0; h.holdMedia()
    h.send('tlda-fragment-goto', 0, 1); h.flush()
    h.Reveal.setCurrentScrollPage(h.sections[2])
    h.ready.shift()({ timedOut: false })
    assert.match(h.replies[0].error, /not the addressed slide/)
    h.Reveal.setCurrentScrollPage(h.sections[0]); h.replies.length = 0
    h.Reveal.scroll.getScrollTriggerBySlide = () => null
    h.ctx.applyCaptureFragmentGoto({ requestId: 'missing' }, 1, h.sections[0], h.ctx.captureGotoSeq, false)
    assert.ok(h.replies.some(reply => /no native page/.test(reply.error)), 'missing mapping must return a correlated refusal')
  } finally { h.dom.window.close() }
})

test('compact, live and laid-out strip paths still step directly without changing scroll position/config', options, () => {
  for (const args of [{ layout: 'compact' }, { capture: false }, { strip: true }]) {
    const h = harness(args)
    try {
      const top = h.viewport.scrollTop, config = JSON.stringify(h.config)
      h.ctx.goToVisibleFragmentCount(1)
      assert.equal(h.state().current, 1)
      assert.equal(h.viewport.scrollTop, top)
      assert.equal(JSON.stringify(h.config), config)
    } finally { h.dom.window.close() }
  }
})

test('atomic snapshot restores through the matching native group and retains total/generation checks', options, async () => {
  const h = harness()
  try {
    h.send('tlda-slide-goto', 1); h.flush()
    const expected = { slideId: 's1', indexh: 1, indexv: 1, current: 2, total: 2 }
    const snapshot = h.ctx.tldaPrepareCaptureSnapshot(expected)
    await snapshot.ready
    h.sections[1].querySelectorAll('.fragment').forEach(el => el.classList.remove('visible'))
    assert.equal(snapshot.freeze().current, 2)
    h.layout()
    assert.deepEqual(h.state(), { slide: 's1', current: 2, total: 2 })
    assert.throws(() => h.ctx.tldaPrepareCaptureSnapshot({ ...expected, total: 3 }), /unmet state/)
    const next = h.ctx.tldaPrepareCaptureSnapshot(expected)
    await next.ready
    h.ctx.captureGotoSeq++
    assert.throws(() => next.freeze(), /superseded generation/)
  } finally { h.dom.window.close() }
})

test('a command superseded during native synchronization does not reapply its older group', options, () => {
  const h = harness()
  try {
    h.send('tlda-slide-goto', 0); h.flush()
    const sync = h.Reveal.scroll.syncScrollPosition.bind(h.Reveal.scroll)
    let supersede = true
    h.Reveal.scroll.syncScrollPosition = () => {
      sync()
      if (supersede) {
        supersede = false
        h.send('tlda-fragment-goto', 1, 1); h.flush()
      }
    }
    h.ctx.goToVisibleFragmentCount(2)
    h.layout()
    assert.deepEqual(h.state(), { slide: 's1', current: 1, total: 2 })
  } finally { h.dom.window.close() }
})

for (const type of ['tlda-slide-goto', 'tlda-fragment-goto']) {
  for (const failure of ['missing native page', 'scroll failure']) {
    test(`${type} dispatch returns one correlated refusal for ${failure} and stops`, options, () => {
      const h = harness()
      try {
        if (failure === 'missing native page') h.Reveal.scroll.getScrollTriggerBySlide = () => null
        else h.viewport.scrollTo = () => { throw new Error('native viewport scroll failed') }
        assert.doesNotThrow(() => h.send(type, 0, 1))
        h.flush()
        assert.equal(h.replies.length, 1)
        assert.equal(h.replies[0].requestId, `${type}-0-1`)
        assert.equal(h.replies[0].type, 'tlda-fragment-state')
        assert.equal(h.replies[0].shapeId, 'clone')
        assert.match(h.replies[0].error, failure === 'missing native page' ? /no native page for s0/ : /native viewport scroll failed/)
        assert.equal(h.timers.length, 0)
        assert.equal(h.ready.length, 0)
      } finally { h.dom.window.close() }
    })
  }

  test(`${type} dispatch does not reply or continue after alignment is superseded`, options, () => {
    for (const throws of [false, true]) {
      const h = harness()
      try {
        const sync = h.Reveal.scroll.syncScrollPosition.bind(h.Reveal.scroll)
        h.Reveal.scroll.syncScrollPosition = () => {
          sync()
          h.ctx.captureGotoSeq++
          if (throws) throw new Error('old alignment failed after supersession')
        }
        assert.doesNotThrow(() => h.send(type, 0, 1))
        h.flush()
        assert.equal(h.replies.length, 0)
        assert.equal(h.timers.length, 0)
        assert.equal(h.ready.length, 0)
      } finally { h.dom.window.close() }
    }
  })
}
