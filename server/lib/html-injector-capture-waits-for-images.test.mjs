/**
 * A capture goto answers only when the addressed slide's images have loaded.
 *
 * Measured 2026-10-21 on Skip's quality-assurance deck: the capture of
 * "When the normal approximation works" came back as bullets over an empty
 * body, capture after capture, while the figure beside it rendered. Both
 * SVGs are complete on disk and served (1,000,159 and 11,111 bytes), the
 * deck page shows them in a browser, and the difference is the megabyte: the
 * bridge answered the walk's slide-goto 50 ms after the address, the walk
 * published the frame, and the runner screenshotted before the lazy image
 * had arrived.
 *
 * The bridge script needs a Reveal runtime jsdom does not have, so the wait
 * is executed as an extracted function against fake images, and the goto
 * wiring is pinned as text, the way html-injector-standalone-nav.test.mjs
 * does.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const INJECTOR = join(here, 'html-injector.mjs')

function extractBridge() {
  const src = readFileSync(INJECTOR, 'utf8')
  const m = /const SLIDES_BRIDGE_SCRIPT = `/.exec(src)
  assert.ok(m, 'SLIDES_BRIDGE_SCRIPT is gone from html-injector.mjs')
  const open = src.indexOf('`', m.index)
  const end = src.indexOf('\n`\n', open)
  assert.notEqual(end, -1, 'could not find the end of SLIDES_BRIDGE_SCRIPT')
  const text = new vm.Script('`' + src.slice(open + 1, end) + '`').runInNewContext({ RENDERED_LINE_MEASUREMENT_BRIDGE: '' })
  return text.replace(/^\s*<script>/, '').replace(/<\/script>\s*$/, '')
}

function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(')
  assert.notEqual(start, -1, name + ' is gone from the bridge script')
  const brace = src.indexOf('{', start)
  let depth = 0
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++
    if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  assert.fail('unbalanced braces in ' + name)
}

/** A fake img: attributes, load state, and listeners the function attaches. */
function fakeImg({ src = null, dataSrc = null, complete = false, naturalWidth = 0 } = {}) {
  const attrs = new Map()
  if (src) attrs.set('src', src)
  if (dataSrc) attrs.set('data-src', dataSrc)
  const listeners = {}
  return {
    complete, naturalWidth,
    getAttribute: name => attrs.has(name) ? attrs.get(name) : null,
    setAttribute: (name, value) => { attrs.set(name, value) },
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn) },
    fire(type) { for (const fn of listeners[type] || []) fn() },
    attrs,
  }
}

function runWait(imgs, maxMs, { target = null, currentImgs = null } = {}) {
  const bridge = extractBridge()
  const fn = extractFunction(bridge, 'whenCurrentSlideImagesLoaded')
  const calls = []
  const timers = []
  const context = {
    Reveal: { getCurrentSlide: () => ({ querySelectorAll: () => currentImgs || imgs }) },
    Array,
    setTimeout: (cb, ms) => { timers.push({ cb, ms }); return timers.length },
    clearTimeout: id => { if (timers[id - 1]) timers[id - 1].cb = null },
    done: () => calls.push('done'),
  }
  context.target = target ? { querySelectorAll: () => imgs } : null
  vm.runInNewContext(`${fn}\nwhenCurrentSlideImagesLoaded(${maxMs}, done, target);`, context)
  return { calls, timers, fireTimer: () => { for (const t of timers) if (t.cb) t.cb() } }
}

test('images already complete: the report goes out at once', () => {
  const { calls } = runWait([fakeImg({ src: 'a.svg', complete: true, naturalWidth: 800 })], 10000)
  assert.deepEqual(calls, ['done'])
})

test('a still-loading image holds the report until it loads; a lazy data-src is promoted first', () => {
  const lazy = fakeImg({ dataSrc: 'big.svg' })
  const loading = fakeImg({ src: 'small.svg', complete: false })
  const { calls, fireTimer } = runWait([lazy, loading], 10000)
  assert.equal(lazy.attrs.get('src'), 'big.svg', 'the lazy image was given its src so it loads during the hold')
  assert.deepEqual(calls, [], 'not yet: two images are in flight')
  loading.fire('load')
  assert.deepEqual(calls, [], 'one is still in flight')
  lazy.fire('load')
  assert.deepEqual(calls, ['done'], 'both loaded, reported once')
  fireTimer()
  assert.deepEqual(calls, ['done'], 'the bound firing afterwards does not report twice')
})

test('an image that never loads is bounded: the report goes out at maxMs with whatever is there', () => {
  const stuck = fakeImg({ src: 'never.svg', complete: false })
  const { calls, timers, fireTimer } = runWait([stuck], 10000)
  assert.deepEqual(calls, [])
  assert.ok(timers.some(t => t.ms === 10000), 'a 10 s bound was armed')
  fireTimer()
  assert.deepEqual(calls, ['done'])
  stuck.fire('load')
  assert.deepEqual(calls, ['done'], 'a late load after the bound does not report again')
})

test('an image that already failed (complete, naturalWidth 0) is terminal: no wait, no bound', () => {
  const failed = fakeImg({ src: 'gone.svg', complete: true, naturalWidth: 0 })
  const { calls, timers } = runWait([failed], 10000)
  assert.deepEqual(calls, ['done'], 'its error fired before any listener could attach; it is done')
  assert.equal(timers.length, 0, 'no bound was armed')
})

test('an image that errors counts as finished', () => {
  const broken = fakeImg({ src: 'missing.svg', complete: false })
  const { calls } = runWait([broken], 10000)
  broken.fire('error')
  assert.deepEqual(calls, ['done'])
})

test('the capture goto (scrollIntoView, walk-only) reports through the wait; the live goto keeps its 50 ms report', () => {
  const bridge = extractBridge()
  const goto = bridge.indexOf("e.data.type === 'tlda-slide-goto'")
  assert.notEqual(goto, -1)
  const segment = bridge.slice(goto, bridge.indexOf("e.data.type === 'tlda-deck-layout'", goto))
  assert.ok(segment.includes('if (e.data.scrollIntoView === true) {') && segment.includes('whenCurrentSlideImagesLoaded(10000'),
    'the walk-only path waits for the slide images')
  assert.ok(segment.includes('restoreStretchFigures();') && segment.includes('reportFragmentState(gotoRequestId);'),
    'and then restores stretch sizing and answers the same request id')
  assert.ok(segment.includes('setTimeout(function() { reportFragmentState(e.data.requestId); }, 50);'),
    'the live navigator path is unchanged')
})

test('a single-slide goto waits on the addressed slide, not on Reveal\'s stale current slide', () => {
  // Scroll-view strip: Reveal still reports slide 1 (all loaded) while the goto
  // addressed slide 3, whose figure is still lazy. Waiting on Reveal's current
  // slide answered at once and the walk screenshotted slide 3 without it.
  const slideOne = [fakeImg({ src: 'logo.svg', complete: true, naturalWidth: 100 })]
  const figure = fakeImg({ dataSrc: 'plot.svg' })
  const stale = runWait([figure], 10000, { currentImgs: slideOne })
  assert.deepEqual(stale.calls, ['done'], 'without the target the wait answered for the wrong slide (the defect)')
  const lazy = fakeImg({ dataSrc: 'plot.svg' })
  const { calls } = runWait([lazy], 10000, { target: true, currentImgs: slideOne })
  assert.equal(lazy.attrs.get('src'), 'plot.svg', 'the addressed slide\'s lazy image was promoted')
  assert.deepEqual(calls, [], 'and the report waits for it')
  lazy.fire('load')
  assert.deepEqual(calls, ['done'])
})

test('the scroll-view goto passes the section it addressed to the wait', () => {
  const bridge = extractBridge()
  const goto = bridge.indexOf("e.data.type === 'tlda-slide-goto'")
  const segment = bridge.slice(goto, bridge.indexOf("e.data.type === 'tlda-deck-layout'", goto))
  assert.ok(segment.includes('gotoTargetSection = gotoSection;') && segment.includes('}, gotoTargetSection);'),
    'the wait is handed the addressed section')
})

test('the walk outwaits the bridge image bound, so a slow figure is captured rather than timed out', () => {
  const walk = readFileSync(join(here, '..', '..', 'src', 'linearizeDeckExport.ts'), 'utf8')
  const bridgeBound = Number(/whenCurrentSlideImagesLoaded\((\d+), function/.exec(extractBridge())[1])
  const bound = Number(/CLONE_IMAGE_WAIT_BOUND_MS = ([\d_]+)/.exec(walk)[1].replace(/_/g, ''))
  assert.equal(bound, bridgeBound, 'the walk names the same bound the bridge waits')
  assert.match(walk, /CLONE_CAPTURE_GOTO_TIMEOUT_MS = CLONE_IMAGE_WAIT_BOUND_MS \+ \d/, 'the capture goto timeout is the bound plus a margin')
  assert.match(walk, /navigateClone\(driver, slide, 'tlda-slide-goto', \{ scrollIntoView: true \}, CLONE_CAPTURE_GOTO_TIMEOUT_MS\)/, 'the held slide-goto uses it')
})
