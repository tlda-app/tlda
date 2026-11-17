import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// Execute the shipped measurement/observer path with queued DOM mutations and
// a deterministic clock. This is a regression test, not rendered UI acceptance.
const injector = readFileSync(new URL('./html-injector.mjs', import.meta.url), 'utf8')
const source = injector.slice(injector.indexOf('  var lastPostedHeights = null;'), injector.indexOf('  function applyDeckLayout('))

function harness({ disableMutations = false, throwOnRead = false } = {}) {
  const timers = new Map()
  const observers = []
  const messages = []
  const reads = []
  const listeners = {}
  let nextTimer = 0
  let fontsReady
  class MutationObserver {
    constructor(callback) { this.callback = callback; this.records = []; observers.push(this) }
    observe(_target, options) { this.options = options; this.connected = !disableMutations }
    disconnect() { this.connected = false; this.records = [] }
    takeRecords() { return this.records.splice(0) }
  }
  const mutate = (type, attributeName) => {
    for (const observer of observers) {
      if (observer.connected && (type === 'childList' ? observer.options.childList : observer.options.attributeFilter.includes(attributeName))) {
        observer.records.push({ type, attributeName })
      }
    }
  }
  const deliver = () => {
    for (const observer of observers) {
      const records = observer.takeRecords()
      if (records.length) observer.callback(records)
    }
  }
  const sections = [0, 1, 2].map(index => {
    let height = index === 2 ? '' : `${100 + index}px`
    let priority = index === 1 ? 'important' : ''
    return {
      id: `slide-${index}`, naturalHeight: 120 + index, naturalWidth: 960,
      style: {
        getPropertyValue: () => height,
        getPropertyPriority: () => priority,
        setProperty(_key, value, nextPriority = '') { height = value; priority = nextPriority; mutate('attributes', 'style') },
        removeProperty() { height = ''; priority = ''; mutate('attributes', 'style') },
      },
      classList: { contains: () => false },
      querySelector: () => null,
      querySelectorAll: () => [],
      get scrollHeight() {
        reads.push(sections.map(section => section.style.getPropertyValue('height')))
        if (throwOnRead) throw new Error('measurement failed')
        return this.naturalHeight
      },
      get scrollWidth() { return this.naturalWidth },
      get offsetWidth() { return this.naturalWidth },
    }
  })
  const pages = sections.map(section => ({ querySelectorAll: () => [section] }))
  const slides = { addEventListener: (name, callback) => { listeners[`slides:${name}`] = callback } }
  const sandbox = {
    window: { parent: { postMessage: message => messages.push(message) }, MutationObserver,
      addEventListener: (name, callback) => { listeners[`window:${name}`] = callback } },
    document: { querySelector: () => slides, fonts: { ready: { then: callback => { fontsReady = callback } } } },
    MutationObserver,
    setTimeout: callback => { const id = ++nextTimer; timers.set(id, callback); return id },
    clearTimeout: id => timers.delete(id),
    deckPageElements: () => pages,
    deckSectionOf: page => page.querySelectorAll()[0],
    Reveal: { getIndices: section => ({ h: sections.indexOf(section), v: 0 }), getConfig: () => ({ width: 960, height: 700 }) },
    shapeId: 'deck', params: new URLSearchParams(), walkthroughHeights: {}, enrichDeckExtentSlide() {},
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const advance = () => {
    deliver()
    const queued = [...timers.values()]
    timers.clear()
    for (const callback of queued) callback()
    deliver()
  }
  return { sandbox, sections, messages, reads, timers, mutate, deliver, advance,
    load: () => listeners['slides:load'](), fonts: () => fontsReady(),
    report: () => sandbox.reportDeckExtent(), measure: () => sandbox.deckContentHeights(pages) }
}

test('unchanged deck stops after the settle measurement instead of repeating every 250 ms', () => {
  const h = harness()
  h.report()
  h.load()
  h.advance()
  assert.equal(h.timers.size, 0, 'measurement writes must not schedule another measurement')
  const reads = h.reads.length
  for (let i = 0; i < 8; i++) h.advance()
  assert.equal(h.reads.length, reads)
  assert.equal(h.messages.length, 1, 'unchanged extent is not re-posted')
})

test('height writes precede all reads and authored inline styles are restored', () => {
  const h = harness()
  assert.deepEqual(Array.from(h.measure()), [120, 121, 122])
  assert.ok(h.reads.every(heights => heights.every(height => height === 'auto')), 'all sections must be measurable before the first layout read')
  assert.deepEqual(h.sections.map(section => [section.style.getPropertyValue('height'), section.style.getPropertyPriority('height')]), [
    ['100px', ''], ['101px', 'important'], ['', ''],
  ])
})

test('late image, font, output and fragment growth re-post the changed extent and then settle', () => {
  const h = harness()
  h.report()
  for (const signal of [h.load, h.fonts, () => h.mutate('childList'), () => h.mutate('attributes', 'class')]) {
    const count = h.messages.length
    h.sections[1].naturalHeight += 200
    signal()
    h.advance()
    assert.equal(h.messages.length, count + 1, 'late content must still grow the deck')
    assert.equal(h.messages.at(-1).slides[1].contentHeight, h.sections[1].naturalHeight)
    assert.equal(h.timers.size, 0, 'growth measurement must settle too')
  }
  h.sections[1].naturalWidth += 200
  h.mutate('attributes', 'width')
  h.advance()
  assert.equal(h.messages.at(-1).slides[1].contentWidth, h.sections[1].naturalWidth)
})

test('growth control detects an observer that was disabled', () => {
  const h = harness({ disableMutations: true })
  h.report()
  h.sections[1].naturalHeight += 200
  h.mutate('childList')
  h.advance()
  assert.notEqual(h.messages.at(-1).slides[1].contentHeight, h.sections[1].naturalHeight,
    'the positive growth assertion must fail when mutation detection is disabled')
})

test('a measurement failure restores authored styles', () => {
  const h = harness({ throwOnRead: true })
  assert.throws(h.measure, /measurement failed/)
  assert.deepEqual(h.sections.map(section => section.style.getPropertyValue('height')), ['100px', '101px', ''])
})

test('real mutations already queued before a direct measurement are retained', () => {
  const h = harness()
  h.report()
  h.sections[1].naturalHeight += 200
  h.mutate('childList')
  // Another bridge caller may measure before the observer's microtask runs.
  h.measure()
  h.advance()
  assert.equal(h.messages.at(-1).slides[1].contentHeight, h.sections[1].naturalHeight)
  assert.equal(h.timers.size, 0)
})
