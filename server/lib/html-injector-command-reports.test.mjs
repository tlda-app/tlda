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

test('a hover step answers with the place it reached, and a return acts only for the step this document took and only from that place', async () => {
  const { context, reports, Reveal } = runBridge()
  const bridge = extractBridge()
  const code = ['livePlace', 'handleParentMessage'].map(name => extractFunction(bridge, name)).join('\n')
  Object.assign(context, { addressFragmentTarget: () => {}, reportSlideHeight: () => {}, setTimeout: () => {}, document: { querySelectorAll: () => [] } })
  vm.runInNewContext(`var hoverStepReached = null;\n${code}\nthis.handleParentMessage = handleParentMessage;`, context)
  const send = data => context.underCommand(data.requestId, () => context.handleParentMessage({ data }))
  const answers = () => JSON.parse(JSON.stringify(reports.filter(r => r.type !== 'tlda-fragment-state')))
  // More steps than the slide has: it stops at its last, and says so.
  send({ type: 'tlda-hover-step', indexh: 3, indexv: 0, current: 4, requestId: 'slide-hover:1' })
  assert.deepEqual(answers().at(-1), { type: 'tlda-hover-step-result', shapeId: 'deck', requestId: 'slide-hover:1', reached: { indexh: 3, indexv: 0, current: 2 } })
  // A return naming a step this document did not take leaves the deck.
  send({ type: 'tlda-hover-return', requestId: 'slide-hover:2', step: 'slide-hover:9', to: { indexh: 3, indexv: 0, current: 0 } })
  assert.deepEqual(answers().at(-1), { type: 'tlda-hover-return-result', shapeId: 'deck', requestId: 'slide-hover:2', returned: false })
  assert.equal(Reveal.getCurrentSlide().querySelectorAll('.fragment.visible').length, 2)
  // A step, then the reader moving off its place: the return leaves the deck.
  send({ type: 'tlda-hover-step', indexh: 3, indexv: 0, current: 2, requestId: 'slide-hover:3' })
  Reveal.prevFragment()
  send({ type: 'tlda-hover-return', requestId: 'slide-hover:4', step: 'slide-hover:3', to: { indexh: 3, indexv: 0, current: 0 } })
  assert.equal(answers().at(-1).returned, false)
  assert.equal(Reveal.getCurrentSlide().querySelectorAll('.fragment.visible').length, 1)
  // A step left where it put the deck: the return goes back, once.
  send({ type: 'tlda-hover-step', indexh: 3, indexv: 0, current: 2, requestId: 'slide-hover:5' })
  send({ type: 'tlda-hover-return', requestId: 'slide-hover:6', step: 'slide-hover:5', to: { indexh: 3, indexv: 0, current: 0 } })
  assert.equal(answers().at(-1).returned, true)
  assert.equal(Reveal.getCurrentSlide().querySelectorAll('.fragment.visible').length, 0)
  send({ type: 'tlda-hover-return', requestId: 'slide-hover:7', step: 'slide-hover:5', to: { indexh: 3, indexv: 0, current: 0 } })
  assert.equal(answers().at(-1).returned, false)
})
