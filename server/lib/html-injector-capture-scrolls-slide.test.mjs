/**
 * Capture-clone scrolling happens before a fragment count is applied,
 * never at report time.
 *
 * The walk grows the clone iframe when a slide's overflowed capture
 * height exceeds the clone height, then re-addresses with
 * tlda-fragment-goto. The height change re-lays Reveal's scroll pages, so
 * the scroll position the goto established points at a different page and
 * the section's reported box becomes a document offset rather than a
 * viewport position; the capture invoker then refuses the state as
 * clipped. Scrolling the section back into view at report time is not a
 * fix: Reveal's scroll view derives fragment progress from scroll
 * position (onScroll activates the fragment trigger whose scroll band
 * holds scrollTop), so a report-time scroll re-derives and can revert an
 * already-stepped replacement state. The scroll therefore happens in the
 * fragment-goto handler, before goToVisibleFragmentCount applies the
 * requested count, with a settle between them.
 *
 * The bridge script needs a Reveal runtime jsdom does not have, so the
 * scroll helper and the report are executed as extracted functions
 * against fakes, and the handler wiring is pinned as text, the way
 * html-injector-capture-waits-for-images.test.mjs does.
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

function runScrollHelper({ captureHold, deckLayoutStyle = null, throws = false }) {
  const bridge = extractBridge()
  const fn = extractFunction(bridge, 'scrollSlideForCapture')
  const calls = []
  const section = {
    scrollIntoView: (opts) => { calls.push(opts); if (throws) throw new Error('scroll failed') },
  }
  const context = { section, nativeCaptureScroll: () => null }
  const prelude = [
    `var captureHold = ${captureHold ? 'true' : 'false'};`,
    `var deckLayoutStyle = ${deckLayoutStyle ? '{}' : 'null'};`,
  ].join('\n')
  vm.runInNewContext(`${prelude}\n${fn}\nscrollSlideForCapture(section);`, context)
  return calls
}

test('capture hold: the scroll helper centers the section in the clone viewport', () => {
  const calls = runScrollHelper({ captureHold: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].block, 'center')
})

test('live bridge (no capture hold): the scroll helper never scrolls', () => {
  assert.equal(runScrollHelper({ captureHold: false }).length, 0)
})

test('capture hold under a strip layout: still never scrolls', () => {
  assert.equal(runScrollHelper({ captureHold: true, deckLayoutStyle: true }).length, 0)
})

test('a throwing scrollIntoView is swallowed: the walk still gets its report', () => {
  assert.doesNotThrow(() => runScrollHelper({ captureHold: true, throws: true }))
})

test('the report itself never scrolls: a report-time scroll would re-derive fragment progress', () => {
  const bridge = extractBridge()
  const fn = extractFunction(bridge, 'reportFragmentState')
  assert.ok(!fn.includes('scrollIntoView'), 'reportFragmentState must not scroll; scrolling belongs before the fragment count is applied')
  assert.ok(!fn.includes('scrollSlideForCapture'), 'reportFragmentState must not call the capture scroll helper')
})

test('capture reports retain authored height and expansion inputs beside the expanded box', () => {
  const fn = extractFunction(extractBridge(), 'reportFragmentState')
  for (const captureHold of [true, false]) {
    const reports = []
    const slide = {
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 12, top: 100, width: 1264, height: 980 }),
      offsetHeight: 1000,
      scrollHeight: 1500,
    }
    const context = {
      window: { parent: { postMessage: message => reports.push(message) } },
      Reveal: { getCurrentSlide: () => slide, getIndices: () => ({ h: 9, v: 0 }) },
      shapeId: 'capture', captureHold,
    }
    vm.runInNewContext(`${fn}\nreportFragmentState('geometry');`, context)
    const box = JSON.parse(JSON.stringify(reports[0].slideBox))
    assert.deepEqual(box, captureHold
      ? { x: 12, y: 100, w: 1264, h: 1470, authoredHeight: 980, offsetHeight: 1000, scrollHeight: 1500 }
      : { x: 12, y: 100, w: 1264, h: 980 })
  }
})

test('capture reports expand height for visible overflowing content nodes without throwing or widening past rect.width', () => {
  const fn = extractFunction(extractBridge(), 'reportFragmentState')
  const reports = []
  const slide = {
    querySelectorAll: (sel) => {
      if (sel === '.fragment') return []
      return [
        {
          parentElement: null,
          closest: () => null,
          getBoundingClientRect: () => ({ left: 12, right: 1450, top: 800, bottom: 1620, width: 1438, height: 820 }),
        },
        {
          parentElement: null,
          closest: (q) => q.includes('.fragment:not(.visible)') ? {} : null,
          getBoundingClientRect: () => ({ left: 12, right: 900, top: 800, bottom: 2100, width: 888, height: 1300 }),
        },
      ]
    },
    getBoundingClientRect: () => ({ left: 12, top: 100, width: 1264, height: 980 }),
    offsetHeight: 1000,
    scrollHeight: 1000,
  }
  const context = {
    window: { parent: { postMessage: message => reports.push(message) } },
    Reveal: { getCurrentSlide: () => slide, getIndices: () => ({ h: 18, v: 0 }) },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', contentVisibility: 'visible', opacity: '1' }),
    shapeId: 'capture',
    captureHold: true,
  }
  vm.runInNewContext(`${fn}\nreportFragmentState('content-nodes');`, context)
  const box = JSON.parse(JSON.stringify(reports[0].slideBox))
  assert.deepEqual(box, {
    x: 12,
    y: 100,
    w: 1264,
    h: 1520,
    authoredHeight: 980,
    offsetHeight: 1000,
    scrollHeight: 1000,
  })
})

test('fragment-goto in a capture clone scrolls before applying the fragment count, with a settle between', () => {
  const bridge = extractBridge()
  const start = bridge.indexOf("e.data.type === 'tlda-fragment-goto'")
  assert.notEqual(start, -1)
  const segment = bridge.slice(start, bridge.indexOf("e.data.type === 'tlda-slide-goto'", start))
  const scrollAt = segment.indexOf('scrollSlideForCapture(')
  const applyAt = segment.indexOf('applyCaptureFragmentGoto(')
  assert.ok(scrollAt !== -1, 'the capture path scrolls the addressed section')
  assert.ok(segment.includes('if (captureHold && !deckLayoutStyle)'), 'scrolling is capture-clone only')
  assert.ok(applyAt > scrollAt, 'the delayed apply runs after the scroll')
  assert.ok(segment.slice(scrollAt, applyAt).includes('setTimeout'), 'a settle separates the scroll from applying the count')
  assert.ok(segment.includes('deckHeld && deckHeld.section'), 'the scrolled section is the addressed one, not Reveal\'s possibly stale current slide')
  assert.ok(segment.includes('++captureGotoSeq'), 'each capture goto takes a freshness token')
})

/**
 * Run applyCaptureFragmentGoto against fakes with manually flushed
 * timers, so a test can supersede the request between its steps.
 * `state.seq` is the bridge counter; bumping it models a newer capture
 * address (a later fragment-goto or slide-goto). The fake re-address
 * flips the current slide to the target only when `readdressLands`, the
 * way a successful setCurrentScrollPage catch-up does.
 */
function applyHarness({ seq = 1, startStale = false, readdressLands = true } = {}) {
  const bridge = extractBridge()
  const fn = extractFunction(bridge, 'applyCaptureFragmentGoto')
  const target = { id: 'target' }
  const other = { id: 'other' }
  const state = { current: startStale ? other : target, seq: 1 }
  const calls = { address: 0, goto: [], report: [] }
  const timers = []
  const context = {
    Reveal: { getCurrentSlide: () => state.current },
    addressFragmentTarget: () => { calls.address++; if (readdressLands) state.current = target },
    goToVisibleFragmentCount: (n) => calls.goto.push(n),
    reportFragmentState: (id) => calls.report.push(id),
    reportSlideHeight: () => {},
    setTimeout: (cb) => { timers.push(cb); return 0 },
  }
  const data = { requestId: 'req-9', indexh: 4, indexv: 1 }
  const ctx = { ...context, data, target }
  vm.runInNewContext(
    `var captureGotoSeq = 1;\n${fn}\nglobalThis.__bump = () => { captureGotoSeq++ };\napplyCaptureFragmentGoto(data, 2, target, ${seq}, false);`,
    ctx,
  )
  const flush = () => { while (timers.length) timers.shift()() }
  return { calls, state, target, other, timers, flush, bump: ctx.__bump }
}

function runApply(opts = {}) {
  const h = applyHarness(opts)
  h.flush()
  return h.calls
}

test('delayed apply on the addressed slide steps and reports for its own request', () => {
  const calls = runApply()
  assert.deepEqual(calls.goto, [2])
  assert.deepEqual(calls.report, ['req-9'])
  assert.equal(calls.address, 0, 'no re-address when already on the target')
})

test('a superseded capture goto neither steps nor reports', () => {
  const calls = runApply({ seq: 0 })
  assert.deepEqual(calls.goto, [], 'a newer request owns the clone')
  assert.deepEqual(calls.report, [])
  assert.equal(calls.address, 0)
})

test('a stale current-slide pointer gets one bounded re-address before stepping', () => {
  const calls = runApply({ startStale: true })
  assert.equal(calls.address, 1, 'exactly one re-address attempt')
  assert.deepEqual(calls.goto, [2], 'steps once the target is current again')
  assert.deepEqual(calls.report, ['req-9'])
})

test('a target still wrong after the re-address is never stepped or reported', () => {
  const calls = runApply({ startStale: true, readdressLands: false })
  assert.equal(calls.address, 1, 'exactly one re-address attempt')
  assert.deepEqual(calls.goto, [], 'never steps another slide under this request')
  assert.deepEqual(calls.report, [], 'no report: the walk times out instead of receiving another slide as success')
})

test('a request superseded between stepping and reporting does not report', () => {
  const h = applyHarness()
  assert.deepEqual(h.calls.goto, [2], 'the count was applied while the request was fresh')
  h.bump() // a newer capture address (fragment-goto or slide-goto) lands
  h.flush() // the delayed report timer now fires
  assert.deepEqual(h.calls.report, [], 'the delayed report rechecks freshness and stays silent')
})

test('a scroll event moving currentSlide between stepping and reporting gets one bounded re-address and re-step', () => {
  const h = applyHarness()
  assert.deepEqual(h.calls.goto, [2])
  // Simulate Reveal onScroll -> syncScrollPosition landing in the second 50ms
  // settle window and moving currentSlide to the neighbouring page.
  h.state.current = h.other
  h.flush()
  assert.equal(h.calls.address, 1, 're-addresses once when currentSlide drifted before the report timer')
  assert.deepEqual(h.calls.goto, [2, 2], 're-applies the fragment count after re-addressing')
  assert.deepEqual(h.calls.report, ['req-9'], 'reports fragment state instead of dropping the request')
})

test('a new slide-goto invalidates a pending capture fragment-goto', () => {
  const bridge = extractBridge()
  const start = bridge.indexOf("e.data.type === 'tlda-slide-goto'")
  assert.notEqual(start, -1)
  const segment = bridge.slice(start, bridge.indexOf("e.data.type === 'tlda-deck-layout'", start))
  assert.ok(segment.includes('if (captureHold) captureGotoSeq++'), 'slide-goto advances the freshness counter in a capture clone')
})

test('slide-goto scrolls the section it addressed, not Reveal\'s possibly stale current slide', () => {
  const bridge = extractBridge()
  const start = bridge.indexOf("e.data.type === 'tlda-slide-goto'")
  assert.notEqual(start, -1)
  const segment = bridge.slice(start, bridge.indexOf("e.data.type === 'tlda-deck-layout'", start))
  assert.ok(segment.includes('scrollSlideForCapture(gotoTargetSection ||'), 'the goto scroll targets the addressed section')
})
