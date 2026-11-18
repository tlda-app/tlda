/**
 * The deck bridge reports each change under the request id of the parent
 * command that caused it, and the reader's own changes under none.
 *
 * Reveal fires fragmentshown/fragmenthidden (and slidechanged) synchronously
 * inside the call that causes them. The bridge carries out each parent
 * command under that command's request id, so the reports those events send
 * carry it; an event outside any command (the reader's keys or clicks) sends
 * a report with no id. A parent that tags its commands, such as a slide hover
 * that steps the deck and puts it back, tells its own changes from the
 * reader's by that id.
 *
 * The bridge needs a Reveal runtime jsdom does not have, so its functions are
 * extracted and run against a Reveal fake that fires events synchronously, the
 * way html-injector-capture-scrolls-slide.test.mjs does, and the message
 * listener's wiring is pinned as text.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'

const here = dirname(fileURLToPath(import.meta.url))
const INJECTOR = join(here, 'html-injector.mjs')

function extractBridge() {
  const src = readFileSync(INJECTOR, 'utf8')
  const m = /const SLIDES_BRIDGE_SCRIPT = `/.exec(src)
  assert.ok(m, 'SLIDES_BRIDGE_SCRIPT is gone from html-injector.mjs')
  const open = src.indexOf('`', m.index)
  const end = src.indexOf('\n`\n', open)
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

function runBridge() {
  const bridge = extractBridge()
  const dom = new JSDOM('<section><p class="fragment" data-fragment-index="0">a</p><p class="fragment" data-fragment-index="1">b</p></section>')
  const slide = dom.window.document.querySelector('section')
  const reports = []
  const handlers = {}
  const fire = type => (handlers[type] || []).forEach(fn => fn({ type }))
  const shown = () => slide.querySelectorAll('.fragment.visible').length
  const fragments = () => Array.from(slide.querySelectorAll('.fragment'))
  // Reveal's own stepping: the class change, then its event, synchronously.
  const Reveal = {
    on: (type, fn) => { (handlers[type] ||= []).push(fn) },
    getCurrentSlide: () => slide,
    getIndices: () => ({ h: 3, v: 0 }),
    nextFragment: () => { fragments()[shown()].classList.add('visible'); fire('fragmentshown') },
    prevFragment: () => { fragments()[shown() - 1].classList.remove('visible'); fire('fragmenthidden') },
  }
  const context = {
    Reveal, shapeId: 'deck', captureHold: false, getComputedStyle: () => ({}),
    nativeCaptureScroll: () => null,
    window: { parent: { postMessage: message => reports.push(message) } },
  }
  const code = ['underCommand', 'reportRevealEvent', 'reportFragmentState', 'getVisibleFragmentCount', 'goToVisibleFragmentCount']
    .map(name => extractFunction(bridge, name)).join('\n')
  vm.runInNewContext(`var commandRequestId = null;\n${code}
    Reveal.on('fragmentshown', reportRevealEvent);
    Reveal.on('fragmenthidden', reportRevealEvent);
    this.underCommand = underCommand; this.goToVisibleFragmentCount = goToVisibleFragmentCount;`, context)
  return { context, reports, Reveal }
}

test('the events a command causes name it as their cause; the reader\'s name none', () => {
  const { context, reports, Reveal } = runBridge()
  context.underCommand('slide-hover:2', () => context.goToVisibleFragmentCount(2))
  assert.deepEqual(reports.map(r => [r.cause, r.current]), [['slide-hover:2', 1], ['slide-hover:2', 2]])
  assert.deepEqual(reports.map(r => r.requestId), [null, null], 'a report part way through a command is not its answer: a walk waiting on requestId must not take it')
  reports.length = 0
  Reveal.prevFragment()
  assert.deepEqual(reports.map(r => [r.cause, r.current]), [[null, 1]], 'the reader\'s step after the command names no cause')
})

test('a command without an id causes reports naming none', () => {
  const { context, reports } = runBridge()
  context.underCommand(undefined, () => context.goToVisibleFragmentCount(1))
  assert.deepEqual(reports.map(r => r.cause), [null])
})

test('a command that throws still ends: later events name no cause', () => {
  const { context, reports, Reveal } = runBridge()
  assert.throws(() => context.underCommand('slide-hover:4', () => { throw new Error('a failing command') }))
  Reveal.nextFragment()
  assert.deepEqual(reports.map(r => r.cause), [null])
})

test('the parent\'s messages run under their own request id, and Reveal\'s events report through it', () => {
  const bridge = extractBridge()
  assert.match(bridge, /underCommand\(e\.data\.requestId, function\(\) \{ handleParentMessage\(e\); \}\)/)
  assert.match(bridge, /Reveal\.on\('fragmentshown', reportRevealEvent\)/)
  assert.match(bridge, /Reveal\.on\('fragmenthidden', reportRevealEvent\)/)
  assert.doesNotMatch(bridge, /Reveal\.on\('fragment(shown|hidden)', reportFragmentState\)/, 'a direct listener reports the event object as its id')
  const slideChanged = bridge.slice(bridge.indexOf("Reveal.on('slidechanged'"), bridge.indexOf("Reveal.on('slidechanged'") + 600)
  assert.match(slideChanged, /reportRevealEvent\(\)/, 'a slide change reports under the command that caused it')
})

test('a frame\'s first report names its load as the cause, not a reader', () => {
  const bridge = extractBridge()
  assert.match(bridge, /setTimeout\(function\(\) \{ reportFragmentState\(null, 'tlda-frame-load'\); \}, 200\)/)
  assert.doesNotMatch(bridge, /setTimeout\(reportFragmentState, 200\)/, 'an untagged first report reads as the reader stepping')
})
