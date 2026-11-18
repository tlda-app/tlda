import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { injectSlidesBridge } from './html-injector.mjs'

// Execute the generated bridge's actual collector, native group operation and
// readiness helpers. Fake only browser rendering and Reveal's native operation;
// these component checks are not a substitute for the served PNG acceptance.
const generated = injectSlidesBridge('<html><head></head><body></body></html>')
function between(start, end) {
  const at = generated.indexOf(start)
  const stop = generated.indexOf(end, at)
  assert.ok(at >= 0 && stop > at, `${start} exists in generated bridge`)
  return generated.slice(at, stop)
}
const raster = between('  function tldaRasterSourceBoxes(', '  // ---- canvas marks over the slides')
const selection = between('    function getVisibleFragmentCount()', '    // Bring in the images')
const readiness = between('    function promoteSlideLazyMedia(', '    function loadSlidesNear(')
const goto = between('    function reportMisaddressed(', '    // Report fragment state to parent')
const receiver = between("  window.addEventListener('message', function(event) {\n    if (event.data?.type !== 'tlda-raster-slide')", '  function isVisibleColor(')
const tick = async () => { for (let i = 0; i < 15; i++) await Promise.resolve() }
function deferred() { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }

function harness({ holdCss = false, holdEncoding = false, onNext } = {}) {
  const dom = new JSDOM('<!doctype html><div class="reveal"><div class="slides"><section id="caveat" data-source-file="deck.qmd"><p data-source-line="1">Question</p><div class="fragment" data-fragment-index="7"><p data-source-line="2">Answer</p></div><div class="fragment" data-fragment-index="7"><p data-source-line="3">Examples</p></div></section><section id="other"></section></div></div>')
  const { document } = dom.window
  const slide = document.getElementById('caveat')
  let current = slide
  const fragments = [...slide.querySelectorAll('.fragment')]
  const show = () => fragments.forEach(f => f.classList.add('visible'))
  const hide = () => fragments.forEach(f => f.classList.remove('visible'))
  for (const [key, value] of Object.entries({ offsetWidth: 1290, scrollWidth: 1290, offsetHeight: 1000, scrollHeight: 1000 })) Object.defineProperty(slide, key, { value })
  const rect = () => ({ left: 0, top: 0, right: 1290, bottom: 1000, width: 1290, height: 1000 })
  slide.getBoundingClientRect = rect
  for (const el of slide.querySelectorAll('p')) el.getBoundingClientRect = rect
  const css = deferred(), encoding = [], timers = [], messages = [], events = []
  const create = document.createElement.bind(document)
  document.createElement = name => name === 'canvas' ? { getContext: () => ({ fillRect() {}, drawImage() {} }),
    toDataURL: () => 'data:image/png;base64,cGl4ZWxz' } : create(name)
  const fonts = deferred()
  Object.defineProperty(document, 'fonts', { value: { ready: fonts.promise } })
  let svg
  const context = { document, captureHold: true, captureGotoSeq: 0, tldaPrepareCaptureSnapshot: null,
    nativeCaptureScroll: () => null, // Existing compact/direct snapshot path.
    requestAnimationFrame: cb => queueMicrotask(() => { events.push('frame'); cb() }),
    setTimeout: cb => { timers.push(cb); return timers.length }, clearTimeout: () => {},
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), XMLSerializer: dom.window.XMLSerializer,
    tldaRasterCss: () => holdCss ? css.promise : Promise.resolve(''),
    tldaImageDataUrl: () => 'data:image/png;base64,aW1hZ2U=',
    tldaReadSlideMarks: () => [{ groups: fragments.some(f => f.classList.contains('visible')) ? 1 : 0 }],
    reportFragmentState: requestId => messages.push({ requestId, current: context.getVisibleFragmentCount().current }),
    reportSlideHeight() {}, addressFragmentTarget() {}, shapeId: 'capture',
    Image: class { set src(value) { svg = decodeURIComponent(value.split(',').slice(1).join(','));
      const finish = () => this.onload(); if (holdEncoding) encoding.push(finish); else queueMicrotask(finish) } },
    Reveal: { getCurrentSlide: () => current, getIndices: el => ({ h: el === slide ? 0 : 1, v: 0 }),
      nextFragment: () => { events.push('next'); show(); onNext?.(document, slide) }, prevFragment: hide, loadSlide() {} },
  }
  let receive
  context.window = { Reveal: context.Reveal, parent: { postMessage: msg => messages.push(msg) },
    addEventListener: (_type, fn) => { receive = fn } }
  vm.createContext(context)
  vm.runInContext(selection + readiness + goto + raster + receiver, context)
  const expectedState = { slideId: 'caveat', indexh: 0, indexv: 0, current: 1, total: 1 }
  return { dom, document, slide, context, expectedState, events, messages, timers, css, fonts, hide, show,
    other: () => { current = document.getElementById('other') },
    bump: () => { context.captureGotoSeq++ },
    encode: () => encoding.shift()(), svg: () => svg,
    send: requestId => receive({ source: context.window.parent,
      data: { type: 'tlda-raster-slide', requestId, expectedState, pixelWidth: 640, sourceBoxes: true } }),
    capture: (expected = expectedState) => context.tldaRasterizeCurrentSlide({ pixelWidth: 640, sourceBoxes: true, expectedState: expected }),
  }
}

test('good goto followed by hide during CSS freezes the requested groups, boxes, marks and DOM together', async () => {
  const h = harness({ holdCss: true, holdEncoding: true })
  try {
    h.context.applyCaptureFragmentGoto({ requestId: 'goto' }, 1, h.slide, 0, false)
    h.timers.shift()()
    assert.equal(h.messages[0].current, 1, 'positive goto acknowledgement')
    const job = h.capture()
    h.fonts.resolve(); await tick()
    h.hide() // Native scroll/resize reset after a correct acknowledgement.
    h.css.resolve(''); await tick()
    assert.match(h.svg(), /class="fragment visible"/)
    h.hide() // Encoding is asynchronous: marks/witness must stay with the copy.
    h.encode()
    const result = await job
    assert.equal(result.copiedState.current, 1)
    assert.equal(result.copiedState.total, 1, 'two elements sharing index 7 are one visible group')
    assert.deepEqual(Array.from(result.sourceBoxes, b => b.line), [1, 2, 3])
    assert.equal(result.marks[0].groups, 1)
  } finally { h.dom.window.close() }
})

test('absolute goto reports failure when readiness finishes with the wrong count or slide', () => {
  for (const wrongSlide of [false, true]) {
    const h = harness()
    try {
      h.context.applyCaptureFragmentGoto({ requestId: 'goto' }, 1, h.slide, 0, false)
      // Pause in the actual image-readiness boundary, after the settle timer.
      let ready
      h.context.whenCurrentSlideImagesLoaded = (_ms, done) => { ready = done }
      h.timers.shift()()
      if (wrongSlide) h.other(); else h.hide()
      ready()
      assert.equal(h.messages.length, 1)
      assert.match(h.messages[0].error, wrongSlide ? /not the addressed slide/ : /expected visible groups 1, observed 0\/1/)
    } finally { h.dom.window.close() }
  }
})

test('newly shown lazy image waits for fonts, frames, load and decode before the snapshot', async () => {
  let img, loaded = false
  const decode = deferred()
  const h = harness({ onNext(document, slide) {
    if (img) return
    img = document.createElement('img'); img.setAttribute('data-src', 'figure.svg'); slide.querySelector('.fragment').appendChild(img)
    Object.defineProperties(img, { complete: { get: () => loaded }, naturalWidth: { get: () => loaded ? 800 : 0 } })
    img.decode = () => decode.promise
  } })
  try {
    let done = false
    const job = h.capture().then(result => { done = true; return result })
    await tick(); assert.equal(h.events.filter(x => x === 'frame').length, 0)
    h.fonts.resolve(); await tick()
    assert.equal(h.events.filter(x => x === 'frame').length, 2)
    assert.equal(img.getAttribute('src'), 'figure.svg')
    assert.equal(done, false)
    loaded = true; img.dispatchEvent(new h.dom.window.Event('load')); await tick()
    assert.equal(done, false, 'load is not decode completion')
    h.hide(); decode.resolve(); await tick()
    const result = await job
    assert.equal(result.copiedState.current, 1)
    assert.match(h.svg(), /data:image\/png;base64,aW1hZ2U=/)
  } finally { h.dom.window.close() }
})

test('unprepared media introduced by final restoration cannot be called a ready snapshot', async () => {
  let calls = 0
  const h = harness({ holdCss: true, onNext(document, slide) {
    if (++calls === 2) { const img = document.createElement('img'); img.src = 'late.svg'; slide.appendChild(img) }
  } })
  try {
    const result = assert.rejects(h.capture(), /media changed after readiness.*expected.*observed/)
    h.fonts.resolve(); await tick(); h.hide(); h.css.resolve('')
    await result
    assert.equal(h.svg(), undefined)
  } finally { h.dom.window.close() }
})

test('superseded ownership fails at the copy and encoding boundaries', async () => {
  for (const duringEncoding of [false, true]) {
    const h = harness({ holdCss: true, holdEncoding: duringEncoding })
    try {
      const result = assert.rejects(h.capture(), /superseded generation.*expected.*observed/)
      h.fonts.resolve(); await tick()
      if (duringEncoding) { h.css.resolve(''); await tick(); h.bump(); h.encode() }
      else { h.bump(); h.css.resolve('') }
      await result
    } finally { h.dom.window.close() }
  }
})

test('wrong slide and impossible count fail without a PNG; optional old raster path remains supported', async () => {
  const h = harness()
  try {
    await assert.rejects(h.capture({ ...h.expectedState, current: 2, total: 2 }), /unmet state.*expected.*observed/)
    await assert.rejects(h.capture({ ...h.expectedState, slideId: 'other' }), /wrong slide.*expected.*observed/)
    await assert.rejects(h.capture({ ...h.expectedState, current: '1' }), /invalid request/)
    const legacy = await h.context.tldaRasterizeCurrentSlide({ pixelWidth: 640 })
    assert.equal(legacy.pngBase64, 'cGl4ZWxz')
    assert.equal(legacy.copiedState, null)
  } finally { h.dom.window.close() }
})

test('snapshot total must match the requested topology while intermediate counts remain valid', async () => {
  const h = harness()
  try {
    h.fonts.resolve()
    await assert.rejects(h.capture({ ...h.expectedState, total: 2 }), /unmet state.*expected.*observed/)
    await assert.rejects(h.capture({ ...h.expectedState, total: '1' }), /invalid request/)
    const initial = await h.capture({ ...h.expectedState, current: 0 })
    assert.equal(initial.copiedState.current, 0)
    assert.equal(initial.copiedState.total, 1)
    assert.equal(initial.sourceBoxes.length, 1)
    const laterGroup = h.document.createElement('div')
    laterGroup.className = 'fragment'; laterGroup.setAttribute('data-fragment-index', '18')
    h.slide.appendChild(laterGroup)
    const intermediate = await h.capture({ ...h.expectedState, total: 2 })
    assert.equal(intermediate.copiedState.current, 1)
    assert.equal(intermediate.copiedState.total, 2, 'an explicitly requested intermediate state is valid')
  } finally { h.dom.window.close() }
})

test('actual receiver correlates copied witness and supersedes an older PNG request', async () => {
  const h = harness({ holdCss: true })
  try {
    h.send('first'); h.fonts.resolve(); await tick()
    h.send('second'); await tick(); h.css.resolve(''); await tick()
    const first = h.messages.find(m => m.requestId === 'first')
    const second = h.messages.find(m => m.requestId === 'second')
    assert.equal(first.ok, false)
    assert.match(first.error, /superseded generation.*expected.*observed/)
    assert.equal(second.ok, true)
    assert.deepEqual(JSON.parse(JSON.stringify(second.copiedState)), { ...h.expectedState, total: 1 })
    assert.equal(second.sourceBoxes.length, 3)
  } finally { h.dom.window.close() }
})

test('a slide change after readiness fails at the synchronous copy boundary', async () => {
  const h = harness({ holdCss: true })
  try {
    const failed = assert.rejects(h.capture(), /wrong slide.*expected.*observed/)
    h.fonts.resolve(); await tick(); h.other(); h.css.resolve('')
    await failed
    assert.equal(h.svg(), undefined)
  } finally { h.dom.window.close() }
})
