/**
 * Bottom-anchored chat list: arrivals hold a reading anchor, the tail
 * bottom-pins, and nothing else moves.
 *
 * EXPERIMENT (exp/bottom-anchor-chat): position is `tail` or `item+offset`.
 * The first upward move captures the visible row and its within-row offset
 * immediately — there is no settle window, no follow radii, and no pin.
 * An arrival while anchored holds by identity; an arrival or shrink at the
 * tail re-pins the bottom edge by exactly the required amount. Extent
 * changes alone move nothing.
 *
 * Renders the real AnchoredChatList in jsdom and drives real scroll events
 * and real item appends through it. Position is read through the list's own
 * handle (`getPosition`), and bottom-pinning is checked as an invariant
 * recomputed from the DOM: slice translation + top gap + rendered rows must
 * reach exactly the viewport bottom.
 *
 * Run explicitly: `node --import tsx --test tests/chat-arrival-settle.test.tsx`.
 * Like tests/chat-anchored-flow-layout.test.tsx this file is .tsx, which the
 * suite runner does not discover: importing FleetChatShape's module graph
 * leaves sockets and message ports open that keep the test process alive after
 * the assertions pass, so a suite run would hang to timeout. The assertions
 * print before the hang; read the ✔/✖ lines rather than the exit.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// The component imports its stylesheet the way the bundler expects. Node has
// no loader for that, so stand one in: the test is about scroll behaviour,
// not styling, and without this the import fails before any assertion.
registerHooks({
  resolve(specifier, context, nextResolve) {
    // AnchoredChatList never touches the terminal; its module graph imports
    // xterm, whose node subpath exports nothing usable here. Stand in a stub
    // so the import succeeds and the list under test is the real one.
    if (specifier === 'xterm') {
      return {
        url: 'data:text/javascript,export class Terminal {}',
        shortCircuit: true,
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

const ROW_H = 100
const VIEWPORT_H = 600
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function mountList({ rowCount = 50 } = {}) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  dom.window.__TLDA_CONFIG__ = {
    name: 'testing',
    database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    licenseKey: '',
  }
  // Row-size observer callbacks, captured so resizeRowAndFlush can drive the
  // same-items-resize path the browser takes when a row settles (thinking
  // line clearing, card collapsing). Identified by what they observe: only
  // the row observer watches [data-chat-item-key] elements (the viewport
  // observer watches the scroller, card hooks watch card innards).
  const rowObserverCbs = new Set()
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class {
      constructor(cb) { this._cb = cb }
      observe(el) { if (el?.hasAttribute?.('data-chat-item-key')) rowObserverCbs.add(this._cb) }
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (callback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  // The component's module graph starts polling intervals; without this the
  // test process never drains its event loop after the assertions pass.
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args) => {
    const timer = realSetInterval(...args)
    timer.unref?.()
    return timer
  })

  let items = Array.from({ length: rowCount }, (_, i) => ({ key: `m${i}` }))
  const indexOf = (key) => items.findIndex(item => item.key === key)
  // Per-row scripted heights (default ROW_H); resizeRowAndFlush overrides one.
  const heights = new Map()
  const heightOf = (key) => heights.has(key) ? heights.get(key) : (indexOf(key) >= 0 ? ROW_H : 0)
  // jsdom does no layout: report the scripted truth per row.
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value() {
      const h = heightOf(this.getAttribute?.('data-chat-item-key') ?? '')
      return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() { return this.classList?.contains('fleet-chat-log-anchored') ? VIEWPORT_H : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get() { return heightOf(this.getAttribute?.('data-chat-item-key') ?? '') },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get() {
      const key = this.getAttribute?.('data-chat-item-key') ?? ''
      const at = indexOf(key)
      if (at < 0) return 0
      let top = 0
      for (let i = 0; i < at; i++) top += heightOf(items[i].key)
      return top
    },
  })

  const React = await import('react')
  globalThis.React = React
  const { act, createElement, createRef } = React
  const { createRoot } = await import('react-dom/client')
  const { AnchoredChatList } = await import('../src/shapes/FleetChatShape.tsx')

  const listRef = createRef()
  const transitions = []
  const root = createRoot(document.getElementById('root'))
  const renderList = () => createElement(AnchoredChatList, {
    ref: listRef,
    items,
    resetKey: 'arrival-settle-test',
    renderItem: (item) => createElement('div', { className: 'test-row-body' }, item.key),
    onStartReached: () => false,
    initialHistoryWindow: 5,
    onTailModeChange: (following, detail) => transitions.push({ following, detail }),
  })
  await act(async () => { root.render(renderList()) })

  const scroller = () => document.querySelector('.fleet-chat-log-anchored')
  const readPosition = () => listRef.current.getPosition()
  const readTranslateY = () => {
    const transform = document.querySelector('.fleet-chat-anchored-slice').style.transform
    const match = /translateY\((-?[\d.]+)px\)/.exec(transform || '')
    return match ? Number(match[1]) : NaN
  }
  const readTopSpacer = () => {
    const h = document.querySelector('[data-anchor-spacer="top"]').style.height
    return Number.parseFloat(h) || 0
  }
  const renderedKeys = () => [...document.querySelectorAll('[data-chat-item-key]')]
    .map(el => el.getAttribute('data-chat-item-key'))
  // Bottom-pin invariant, recomputed from the DOM plus the scripted row
  // heights: in tail mode the last rendered row's bottom must sit exactly
  // at the viewport bottom. Zero means pinned.
  const bottomPinError = () => {
    const rows = renderedKeys().reduce((sum, key) => sum + heightOf(key), 0)
    return (readTranslateY() + readTopSpacer() + rows) - (scroller().scrollTop + VIEWPORT_H)
  }
  const scrollBy = async (delta) => {
    await act(async () => {
      const el = scroller()
      el.scrollTop = el.scrollTop + delta
      el.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }))
    })
  }
  const appendRow = async (key) => {
    items = [...items, { key }]
    await act(async () => { root.render(renderList()) })
  }
  // Same-items resize through the row observer (no render of ours): the row
  // settles to a new height and the observer reports it, exactly as the
  // browser does when a thinking line clears or a card collapses. The
  // observer coalesces onto rAF (setTimeout 0 here); the sleep flushes it.
  const resizeRowAndFlush = async (key, h) => {
    heights.set(key, h)
    await act(async () => {
      for (const cb of rowObserverCbs) cb()
      await sleep(10)
    })
  }
  const unmount = async () => {
    await act(async () => root.unmount())
    dom.window.close()
  }
  return { listRef, transitions, readPosition, readTranslateY, readTopSpacer, renderedKeys, bottomPinError, scrollBy, appendRow, resizeRowAndFlush, unmount }
}

test('mount starts at the tail, bottom-pinned', async () => {
  const list = await mountList()
  try {
    assert.deepEqual(list.readPosition(), { mode: 'tail' })
    assert.equal(list.listRef.current.isAtTail(), true)
    assert.equal(list.bottomPinError(), 0)
    assert.equal(list.transitions.length, 0)
  } finally {
    await list.unmount()
  }
})

test('the first upward move captures the visible row and its offset', async () => {
  const list = await mountList()
  try {
    // 50 rows of 100px over a 600px viewport: the viewport top cuts the
    // tail paint exactly at m43's top, so a 100px push captures (m42, 0).
    await list.scrollBy(-100)
    assert.deepEqual(list.readPosition(), { mode: 'anchor', key: 'm42', offset: 0 })
    assert.equal(list.listRef.current.isAtTail(), false)
    assert.deepEqual(list.transitions.map(t => t.following), [false])
  } finally {
    await list.unmount()
  }
})

test('a sub-row push captures a within-row offset', async () => {
  const list = await mountList()
  try {
    await list.scrollBy(-30)
    assert.deepEqual(list.readPosition(), { mode: 'anchor', key: 'm42', offset: 70 })
    assert.deepEqual(list.transitions.map(t => t.following), [false])
  } finally {
    await list.unmount()
  }
})

test('an arrival while anchored holds the anchor exactly', async () => {
  const list = await mountList()
  try {
    await list.scrollBy(-100)
    assert.deepEqual(list.readPosition(), { mode: 'anchor', key: 'm42', offset: 0 })
    await list.appendRow('m50-settle-arrival')
    assert.deepEqual(
      list.readPosition(), { mode: 'anchor', key: 'm42', offset: 0 },
      'an arrival must not move a reading anchor',
    )
    assert.deepEqual(list.transitions.map(t => t.following), [false])
  } finally {
    await list.unmount()
  }
})

test('walking past the last row bottom returns to the tail', async () => {
  const list = await mountList()
  try {
    await list.scrollBy(-100)
    assert.deepEqual(list.transitions.map(t => t.following), [false])
    await list.scrollBy(200) // down, but short of the end: still reading
    assert.deepEqual(list.readPosition(), { mode: 'anchor', key: 'm44', offset: 0 })
    assert.deepEqual(list.transitions.map(t => t.following), [false])
    await list.scrollBy(1000) // past the last row's bottom: tail again
    assert.deepEqual(list.readPosition(), { mode: 'tail' })
    assert.equal(list.bottomPinError(), 0)
    assert.deepEqual(list.transitions.map(t => t.following), [false, true])
  } finally {
    await list.unmount()
  }
})

test('an arrival at the tail slides the window and stays pinned', async () => {
  const list = await mountList()
  try {
    assert.equal(list.bottomPinError(), 0)
    await list.appendRow('m50-tail-arrival')
    assert.deepEqual(list.readPosition(), { mode: 'tail' })
    assert.equal(list.renderedKeys()[list.renderedKeys().length - 1], 'm50-tail-arrival')
    assert.ok(!list.renderedKeys().includes('m36'), 'the window slides: oldest rendered row leaves')
    assert.equal(list.bottomPinError(), 0, 'the newest edge stays pinned')
    assert.equal(list.transitions.length, 0, 'staying at the tail is not a transition')
  } finally {
    await list.unmount()
  }
})

test('a tail shrink re-pins the bottom edge instead of gapping', async () => {
  // Skip, 2026-09-30 night: "new rows appear then bounce down and back up."
  // A thinking line clearing shrinks the tail; the bottom edge stays pinned
  // by definition, so older rows move down by exactly the shrink. Necessary
  // motion — and nothing else moves, with no gap below and no transition.
  const list = await mountList()
  try {
    await list.appendRow('m50-arrival')
    assert.equal(list.bottomPinError(), 0)
    // The last row settles shorter with no items change — the row observer
    // reports it, as the browser does when a thinking line clears.
    await list.resizeRowAndFlush('m50-arrival', 40)
    assert.deepEqual(list.readPosition(), { mode: 'tail' })
    assert.deepEqual(list.transitions.map(t => t.following), [], 'still following: no transition fires')
    assert.equal(list.bottomPinError(), 0, 'the newest edge stays pinned through the shrink')
  } finally {
    await list.unmount()
  }
})

test('a short history sits at the bottom with the spare space above', async () => {
  const list = await mountList({ rowCount: 3 })
  try {
    assert.deepEqual(list.readPosition(), { mode: 'tail' })
    assert.equal(list.readTopSpacer(), 300, '600px viewport minus 3x100px rows stays above')
    assert.equal(list.bottomPinError(), 0, 'the last row bottom sits at the viewport bottom')
  } finally {
    await list.unmount()
  }
})

test('an upward push over a short history clamps at the tail', async () => {
  const list = await mountList({ rowCount: 3 })
  try {
    await list.scrollBy(-100)
    assert.deepEqual(list.readPosition(), { mode: 'tail' }, 'nothing older to reveal: no capture')
    assert.equal(list.readTopSpacer(), 300)
    assert.equal(list.transitions.length, 0)
  } finally {
    await list.unmount()
  }
})
