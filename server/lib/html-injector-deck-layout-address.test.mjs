import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const INJECTOR = join(here, 'html-injector.mjs')

/**
 * Reveal's scroll view resolves its address to the first page on every layout
 * or resize pass, after layout() has returned. The bridge records the page the
 * parent addressed and puts reveal back on it when it moves onto the first page
 * unasked. These tests EXECUTE the shipped addressFragmentTarget (which records
 * the page) and holdDeckAddress (which restores it) against stub pages.
 */

function extractBridge() {
  const src = readFileSync(INJECTOR, 'utf8')
  const m = /const SLIDES_BRIDGE_SCRIPT = `/.exec(src)
  assert.ok(m, 'SLIDES_BRIDGE_SCRIPT is gone from html-injector.mjs')
  const open = src.indexOf('`', m.index)
  const end = src.indexOf('\n`\n', open)
  assert.notEqual(end, -1, 'could not find the end of SLIDES_BRIDGE_SCRIPT')
  const text = new vm.Script('`' + src.slice(open + 1, end) + '`').runInNewContext({
    RENDERED_LINE_MEASUREMENT_BRIDGE: '',
  })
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

function stubStyle(preset = {}, presetPri = {}) {
  const props = { ...preset }
  const pris = { ...presetPri }
  return {
    _props: props,
    setProperty: (k, v, p) => {
      props[k] = String(v)
      if (p) pris[k] = p
      else delete pris[k]
    },
    getPropertyValue: (k) => (k in props ? props[k] : ''),
    getPropertyPriority: (k) => pris[k] || '',
    removeProperty: (k) => {
      delete props[k]
      delete pris[k]
    },
  }
}



function stubDeck(count) {
  const sections = Array.from({ length: count }, (_, i) => ({ id: `slide-${i}`, at: { h: Math.floor(i / 2), v: i % 2 } }))
  const pages = sections.map(section => ({ querySelector: sel => (sel === 'section' ? section : null) }))
  let current = 0
  const moves = []
  const Reveal = {
    isScrollView: () => true,
    getCurrentSlide: () => sections[current],
    getIndices: section => (section ? section.at : { h: current, v: 0 }),
    setCurrentScrollPage: (section, index) => { current = index; moves.push([section.id, index]) },
  }
  return { sections, pages, Reveal, moves, current: () => sections[current].id, reset: () => { current = 0 }, goTo: i => { current = i } }
}

function bridgeContext(deck, { scrollView = true } = {}) {
  const bridge = extractBridge()
  const src = ['deckSectionOf', 'deckPageAtAddress', 'addressFragmentTarget', 'holdDeckAddress'].map(name => extractFunction(bridge, name)).join('\n')
  const sandbox = {
    deckHeld: null,
    deckLayoutStyle: null, // no strip layout yet: the address can be reset before it is applied
    restores: 0,
    restoreStretchFigures() { sandbox.restores++ },
    Reveal: scrollView ? deck.Reveal : { ...deck.Reveal, isScrollView: () => false },
    document: { querySelectorAll: sel => (sel === '.scroll-page' ? deck.pages : []) },
  }
  vm.createContext(sandbox)
  vm.runInContext(src, sandbox)
  return {
    address: data => vm.runInContext('addressFragmentTarget', sandbox)(data),
    hold: current => vm.runInContext('holdDeckAddress', sandbox)(current),
    held: () => sandbox.deckHeld,
    restores: () => sandbox.restores,
  }
}

test('the page the parent addresses is recorded, and a reset onto the first page is put back', () => {
  const deck = stubDeck(6)
  const bridge = bridgeContext(deck)
  bridge.address({ indexh: 1, indexv: 1 })
  assert.equal(deck.current(), 'slide-3', 'the parent addressed h=1, v=1, which is page 3')
  assert.equal(bridge.held().index, 3)
  deck.reset() // a layout pass puts reveal back on the first page
  assert.equal(bridge.hold(deck.sections[0]), true)
  assert.equal(deck.current(), 'slide-3', 'reveal is back on the addressed page')
})

test('a move the parent did not make onto another page is left alone', () => {
  const deck = stubDeck(6)
  const bridge = bridgeContext(deck)
  bridge.address({ indexh: 1, indexv: 1 })
  assert.equal(bridge.hold(deck.sections[4]), false)
  assert.equal(bridge.hold(deck.sections[3]), false, 'the addressed page itself is not a move')
})

test('nothing is held for the first page, before any address, or outside scroll view', () => {
  const first = stubDeck(4)
  const atFirst = bridgeContext(first)
  atFirst.address({ indexh: 0, indexv: 0 })
  assert.equal(atFirst.hold(first.sections[0]), false, 'the first page is its own address')
  const unaddressed = stubDeck(4)
  assert.equal(bridgeContext(unaddressed).hold(unaddressed.sections[0]), false, 'no address has been made')
  const paged = stubDeck(4)
  const outside = bridgeContext(paged, { scrollView: false })
  outside.address({ indexh: 1, indexv: 0 })
  paged.reset()
  assert.equal(outside.hold(paged.sections[0]), false, 'a deck that is not in scroll view keeps reveal\'s own address')
})

test('the latest address is held even when reveal is already on that page', () => {
  const deck = stubDeck(6)
  const bridge = bridgeContext(deck)
  bridge.address({ indexh: 1, indexv: 1 }) // page 3 is addressed and current
  deck.goTo(5) // reveal is on page 5 without the bridge having been asked
  bridge.address({ indexh: 2, indexv: 1 }) // the parent addresses page 5: nothing to move
  deck.reset() // a layout pass puts reveal back on the first page
  assert.equal(bridge.hold(deck.sections[0]), true)
  assert.equal(deck.current(), 'slide-5', 'reveal is back on the page addressed last, not the one before')
})

test('stretch figures are sized again after the bridge moves reveal, since the move leaves them at 0x0', () => {
  const deck = stubDeck(6)
  const bridge = bridgeContext(deck)
  bridge.address({ indexh: 1, indexv: 1 }) // moves reveal onto page 3
  assert.equal(bridge.restores(), 1, 'addressing a page other than the current one moves reveal')
  bridge.address({ indexh: 1, indexv: 1 }) // already there: no move
  assert.equal(bridge.restores(), 1, 'no move, no pass to undo')
  deck.reset()
  assert.equal(bridge.hold(deck.sections[0]), true)
  assert.equal(bridge.restores(), 2, 'putting reveal back onto the addressed page is a move too')
  assert.equal(bridge.hold(deck.sections[4]), false)
  assert.equal(bridge.restores(), 2, 'a hold that moves nothing restores nothing')
})

/**
 * Run the shipped applyDeckLayout against a deck whose native layout resets
 * its address and fragment. Parent rectangle updates must leave both alone.
 */
function layoutRun({ held = null, startPage }) {
  const deck = stubDeck(6)
  const sectionStubs = deck.sections.map(section => ({
    ...section, scrollHeight: 100, style: stubStyle(), classList: { contains: () => false },
  }))
  const pages = sectionStubs.map(section => ({ querySelector: sel => (sel === 'section' ? section : null), style: stubStyle() }))
  let current = startPage
  let fragment = 2
  let layoutCalls = 0
  const moves = []
  const Reveal = {
    isScrollView: () => true,
    getConfig: () => ({ height: 1000 }),
    getCurrentSlide: () => sectionStubs[current],
    getIndices: section => (section ? section.at : { h: current, v: 0 }),
    layout: () => { layoutCalls++; current = 0; fragment = -1 },
    setCurrentScrollPage: (section, index) => { current = index; moves.push(index) },
  }
  const bridge = extractBridge()
  const src = ['deckSectionOf', 'applyDeckLayout'].map(name => extractFunction(bridge, name)).join('\n')
  const sandbox = {
    pendingDeckLayout: null, deckLayoutRetry: null, deckLayoutStyle: null,
    deckHeld: held && { section: sectionStubs[held], index: held },
    setTimeout, clearTimeout, Reveal,
    restoreStretchFigures() {},
    document: {
      querySelector: sel => (sel === '.scroll-page' ? pages[0] : null),
      querySelectorAll: sel => (sel === '.scroll-page' ? pages : []),
      createElement: () => ({ textContent: '' }),
      head: { appendChild: () => {} },
    },
    __layout: { rects: pages.map((_, i) => ({ index: i, indexh: Math.floor(i / 2), indexv: i % 2, x: i * 1900, y: 0, width: 1290, height: 1000 })) },
  }
  vm.createContext(sandbox)
  vm.runInContext(src + '\napplyDeckLayout(__layout);', sandbox)
  return { current: () => sectionStubs[current].id, fragment: () => fragment, layoutCalls: () => layoutCalls, moves }
}

test('parent rectangle placement preserves the current vertical slide and fragment without native relayout', () => {
  // Page 3 is the slide at h=1, v=1: a vertical child. The argumentless
  // getIndices() answers h=3, v=0 for it, which names a different slide.
  const run = layoutRun({ startPage: 3 })
  assert.equal(run.current(), 'slide-3', 'the current vertical child stays addressed')
  assert.equal(run.fragment(), 2, 'the current fragment stays unchanged')
  assert.equal(run.layoutCalls(), 0, 'parent placement does not rebuild native scroll pages')
  assert.deepEqual(run.moves, [], 'placement does not move the current address')
})

test('parent rectangle placement leaves address reconciliation to the existing navigation path', () => {
  const run = layoutRun({ held: 5, startPage: 2 })
  assert.equal(run.current(), 'slide-2')
  assert.equal(run.fragment(), 2)
  assert.deepEqual(run.moves, [])
})
