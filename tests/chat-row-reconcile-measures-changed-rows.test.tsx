// A re-render of a long chat in which nothing changed measures no rows, and a
// one-item change measures that row, not every rendered row.
//
// Skip's profile of a canvas pan (build 9c25c8b23) put 27–29% of the in-pan
// samples in reconcileRowHeights, which read getBoundingClientRect on every
// rendered row each time the list's `items` array was rebuilt, and a quarter
// of all JS in getBoundingClientRect itself. The rebuilt array carries fresh
// objects with the same content, so identity alone says nothing changed.
//
// The observer stub reports a row when it is first observed, as the browser
// does for a new observation, so a component that re-observes its rows on
// every render is caught re-measuring them here too.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'xterm') return { url: 'data:text/javascript,export class Terminal {}', shortCircuit: true }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

const VIEWPORT_H = 600
const ROW_H = 100
const ROWS = 400

test('a long chat re-measures only the rows whose content changed', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  ;(dom.window as any).__TLDA_CONFIG__ = {
    name: 'testing',
    database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    licenseKey: '',
  }

  // Initial observations are delivered on the next turn, the way the browser
  // reports a newly observed element at its next rendering opportunity.
  const pending: Array<() => void> = []
  class TestResizeObserver {
    cb: ResizeObserverCallback
    els = new Set<Element>()
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(el: Element) {
      if (this.els.has(el)) return
      this.els.add(el)
      // Rows only; the viewport observer keeps the clientHeight it read at mount.
      if (!el.hasAttribute('data-chat-item-key')) return
      pending.push(() => {
        if (this.els.has(el)) this.cb([{ target: el } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
      })
    }
    unobserve(el: Element) { this.els.delete(el) }
    disconnect() { this.els.clear() }
  }
  const flushObservers = () => { for (const run of pending.splice(0)) run() }

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    Event: dom.window.Event,
    Blob: dom.window.Blob,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: TestResizeObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const timer = realSetInterval(...args)
    ;(timer as any).unref?.()
    return timer
  }) as typeof setInterval

  const keys = Array.from({ length: ROWS }, (_, i) => `m${i}`)
  const html = new Map<string, string>(keys.map(key => [key, `body ${key}`]))
  const realHeights = new Map<string, number>(keys.map(key => [key, ROW_H]))
  // Fresh objects on every call, as FleetChat's rawItems rebuild produces.
  const buildItems = () => keys.map(key => ({ key, html: html.get(key)! }))

  let rowRectReads = 0
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      const key = this.getAttribute?.('data-chat-item-key')
      if (key) rowRectReads++
      const h = realHeights.get(key ?? '') ?? 0
      return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log-anchored') ? VIEWPORT_H : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) { return realHeights.get(this.getAttribute?.('data-chat-item-key') ?? '') ?? 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      const at = keys.indexOf(this.getAttribute?.('data-chat-item-key') ?? '')
      let top = 0
      for (let i = 0; i < at; i++) top += realHeights.get(keys[i]) ?? 0
      return top
    },
  })

  const React = await import('react')
  ;(globalThis as any).React = React
  const { act, createElement, createRef } = React
  const { createRoot } = await import('react-dom/client')
  const { AnchoredChatList } = await import('../src/shapes/FleetChatShape.tsx')

  const root = createRoot(document.getElementById('root')!)
  const listRef = createRef<any>()
  const render = () => root.render(createElement(AnchoredChatList as any, {
    ref: listRef,
    items: buildItems(),
    resetKey: 'reconcile-count',
    // A new function each render, as FleetChat passes one.
    renderItem: (item: { key: string, html: string }) => createElement('div', { className: 'test-row-body' }, item.html),
    onStartReached: () => false,
  }))
  const settle = async () => {
    for (let i = 0; i < 4; i++) await act(async () => { flushObservers(); await new Promise(resolve => setTimeout(resolve, 0)) })
  }
  await act(async () => render())
  await settle()
  await act(async () => { listRef.current.scrollToTail() })
  await settle()

  const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
  const rendered = document.querySelectorAll('[data-chat-item-key]').length
  console.log(`rendered rows=${rendered} of ${ROWS}`)
  assert.ok(rendered >= 10, 'the window must render a real number of rows for the count to mean anything')
  assert.equal(listRef.current.isAtTail(), true)

  // 1. The items array rebuilt with identical content: nothing to measure.
  rowRectReads = 0
  await act(async () => render())
  await settle()
  const unchangedReads = rowRectReads
  console.log(`unchanged rebuild: row rect reads=${unchangedReads} (rendered rows=${rendered})`)
  assert.equal(unchangedReads, 0, `an unchanged re-render measured ${unchangedReads} rows`)

  // 2. One row's content changes and it grows: that row, and only it.
  const last = keys[keys.length - 1]
  html.set(last, 'a longer body that wraps')
  realHeights.set(last, 260)
  rowRectReads = 0
  await act(async () => render())
  const changedReads = rowRectReads
  await settle()
  console.log(`one-item change: row rect reads in the commit=${changedReads}, after observers=${rowRectReads}`)
  assert.equal(changedReads, 1, `a one-item change measured ${changedReads} rows in its commit`)
  assert.ok(rowRectReads <= 1, `a one-item change measured ${rowRectReads} rows in all`)

  // The change still lands: following keeps the grown newest row on the bottom.
  const slice = document.querySelector('.fleet-chat-anchored-slice') as HTMLElement
  const translate = Number(/translateY\((-?[\d.]+)px\)/.exec(slice.style.transform)?.[1])
  const modelTop = scroller.scrollTop - translate
  const lastRow = document.querySelector(`[data-chat-item-key="${last}"]`) as HTMLElement
  assert.equal(lastRow.offsetTop + lastRow.offsetHeight - modelTop, VIEWPORT_H, 'the grown newest row must sit on the panel bottom')
  assert.equal(listRef.current.isAtTail(), true)

  await act(async () => root.unmount())
  dom.window.close()
})
