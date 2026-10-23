// Skip's invariant, mounted: a card ABOVE where he is reading can change size
// without moving what is on his screen.
//
// His report: "i try to read elsewhere and i can for a sec then it fuckign
// replaces what i'm reading ... that's fkign broken behavior for offscreen shit
// to displace onscreen no matter what". The card in question is a fleet search
// results card — "Session Logs" is one of the fixed group labels. The nested
// search root can change height without a render of AnchoredChatList.
//
// THE OBSERVER IS REAL HERE, DELIBERATELY. The sibling harness
// (chat-anchored-flow-layout.test.tsx) stubs ResizeObserver as a no-op, which
// is fine for what it tests. It is not fine here: production reacts to a
// no-render height change through `rowSizeObserverRef`, so a no-op stub would
// make this test fail for the stub's reason rather than the product's — a stub
// reporting a state it does not produce. The stub below records its observed
// elements and fires them on demand, so the path under test is the real one.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const VIEWPORT_H = 600

// Same loader stand-ins as the sibling flow-layout harness: the component
// imports a stylesheet and its module graph reaches xterm, neither of which
// Node can load here, and neither of which this test is about.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'xterm') {
      return { url: 'data:text/javascript,export class Terminal {}', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
    return nextLoad(url, context)
  },
})

test('offscreen resizes hold the message during departure and history reading, preserving tail follow', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })

  // A working observer: production registers rows with it, and the test decides
  // when a growth is delivered. Callbacks are kept per instance so a disconnect
  // genuinely stops delivery, as the real one does.
  const observers = new Set<{ cb: ResizeObserverCallback; els: Set<Element> }>()
  class TestResizeObserver {
    cb: ResizeObserverCallback
    els = new Set<Element>()
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb
      observers.add(this as any)
    }
    observe(el: Element) { this.els.add(el) }
    unobserve(el: Element) { this.els.delete(el) }
    disconnect() { this.els.clear(); observers.delete(this as any) }
  }
  const deliverResize = (el: Element) => {
    for (const o of observers) {
      if (!o.els.has(el)) continue
      const entry = { target: el, contentRect: el.getBoundingClientRect() } as unknown as ResizeObserverEntry
      o.cb([entry], {} as ResizeObserver)
    }
  }

  // The component's module graph reads the server-injected config at import
  // time and refuses a fallback by design, so the page must carry one.
  ;(dom.window as any).__TLDA_CONFIG__ = {
    name: 'testing',
    database: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    store: { http: 'https://tlda.test', ws: 'wss://tlda.test' },
    licenseKey: '',
  }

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

  // A long history with one card early in it — his search card — then plenty
  // below it to read.
  const items = [
    ...Array.from({ length: 8 }, (_, i) => ({ key: `a${i}` })),
    { key: 'searchcard' },
    ...Array.from({ length: 60 }, (_, i) => ({ key: `b${i}` })),
  ]
  const realHeights = new Map<string, number>()
  for (const item of items) realHeights.set(item.key, item.key === 'searchcard' ? 600 : 80)

  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      const key = (this as HTMLElement).getAttribute?.('data-chat-item-key') ?? ''
      const h = realHeights.get(key) ?? 0
      return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
    },
  })
  // Exactly the sibling harness's mocks. An earlier version of this file
  // returned a height for EVERY element, including the scroller, and defined no
  // offsetTop; the anchoring math then had no viewport and no row positions to
  // converge against and the mount hung. The scroller reports the viewport, rows
  // report their own height, and offsetTop is the cumulative sum above.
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
      const key = this.getAttribute?.('data-chat-item-key') ?? ''
      const at = items.findIndex(item => item.key === key)
      if (at < 0) return 0
      let top = 0
      for (let i = 0; i < at; i++) top += realHeights.get(items[i].key) ?? 0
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
  const transitions: boolean[] = []
  await act(async () => {
    root.render(createElement(AnchoredChatList as any, {
      ref: listRef,
      items,
      resetKey: 'offscreen-growth',
      renderItem: (item: { key: string }) => createElement('div', { className: 'test-row-body' }, item.key),
      onStartReached: () => false,
      initialHistoryWindow: 20,
      onTailModeChange: (following: boolean) => transitions.push(following),
    }))
  })

  const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
  assert.ok(scroller, 'the anchored scroller must mount')

  // Deliver the product's departure timer explicitly. A loaded host can take
  // longer than 250ms to finish act(), so wall-clock sleeps can miss the very
  // window this test must exercise. Other timers keep their normal behavior.
  const departureTimers = new Map<number, () => void>()
  let timerId = -1
  const realTimeout = dom.window.setTimeout.bind(dom.window)
  const realClearTimeout = dom.window.clearTimeout.bind(dom.window)
  dom.window.setTimeout = ((handler: (...args: any[]) => void, timeout?: number, ...args: any[]) => {
    if (timeout !== 250) return realTimeout(handler, timeout, ...args)
    const id = timerId--
    departureTimers.set(id, () => handler(...args))
    return id
  }) as typeof dom.window.setTimeout
  dom.window.clearTimeout = (id?: number) => {
    if (id != null && departureTimers.delete(id)) return
    realClearTimeout(id)
  }

  // Prime the card's real height, then return to the tail before a native
  // scroll away. The sensor's absolute scrollTop is not a reading position.
  await act(async () => { listRef.current.scrollToKey('b2') })
  await act(async () => { listRef.current.scrollToTail() })
  transitions.length = 0
  const readModelTop = () => {
    const slice = document.querySelector('.fleet-chat-anchored-slice') as HTMLElement
    const translate = Number(/translateY\((-?[\d.]+)px\)/.exec(slice.style.transform)?.[1])
    assert.ok(Number.isFinite(translate), 'the slice must have a measured translation')
    return scroller.scrollTop - translate
  }
  const tailPosition = readModelTop()
  // b2 is just inside the viewport; the search card is above it and remains
  // mounted in the overscan window. We assert both instead of silently skipping
  // delivery if virtualization removed the card.
  await act(async () => {
    scroller.scrollTop += 1340 - tailPosition
    scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }))
  })
  const readingPosition = readModelTop()
  console.log(`SETUP modelTop=${readingPosition} tailTop=${tailPosition} sensorTop=${scroller.scrollTop}`)
  assert.equal(listRef.current.isAtTail(), false, 'the reader must genuinely leave the tail')
  assert.equal(readingPosition, 1340)
  assert.ok(tailPosition - readingPosition > VIEWPORT_H)
  assert.deepEqual(transitions, [], 'the departure must still be settling')
  assert.equal(departureTimers.size, 1, 'the product must have armed its departure timer')

  // The card above him grows, the way a search group expanding does.
  const cardRow = document.querySelector('[data-chat-item-key="searchcard"]') as HTMLElement | null
  assert.ok(cardRow, 'the offscreen card must be mounted and observed')
  assert.ok(cardRow.offsetTop + realHeights.get('searchcard')! <= readingPosition, 'the whole card must be above the viewport')
  const readerRow = document.querySelector('[data-chat-item-key="b2"]') as HTMLElement
  assert.ok(readerRow, 'the message being read must be mounted')
  const beforeY = readerRow.offsetTop - readingPosition
  assert.ok(beforeY >= 0 && beforeY < VIEWPORT_H, 'the measured message must actually be on screen')
  realHeights.set('searchcard', 1400)
  await act(async () => { deliverResize(cardRow) })

  // The invariant. Not "the number is close" — his complaint is that the thing
  // he was reading was replaced, so the position must be held exactly, within
  // the half-pixel the reconcile path itself uses as its own threshold.
  const afterY = readerRow.offsetTop - readModelTop()
  const moved = afterY - beforeY
  console.log(`RESULT modelTop=${readModelTop()} messageYBefore=${beforeY} messageYAfter=${afterY} moved=${moved}`)
  assert.ok(
    Math.abs(moved) <= 0.5,
    `growth above the reader moved the message: was y=${beforeY}, now y=${afterY}`,
  )

  assert.deepEqual(transitions, [], 'large growth must also occur during departure')
  realHeights.set('searchcard', 6600)
  await act(async () => { deliverResize(cardRow) })
  assert.equal(readerRow.offsetTop - readModelTop(), beforeY, 'large growth must hold the message too')
  const grownTail = [...realHeights.values()].reduce((sum, height) => sum + height, 0) - VIEWPORT_H
  console.log(`DEPARTURE modelTop=${readModelTop()} originalTailTop=${tailPosition} grownTailTop=${grownTail}`)
  assert.ok(grownTail - readModelTop() > VIEWPORT_H, 'growth must leave the reader in history')

  await act(async () => {
    const callbacks = [...departureTimers.values()]
    departureTimers.clear()
    assert.equal(callbacks.length, 1)
    callbacks[0]()
  })
  assert.deepEqual(transitions, [false], 'staying in history must commit follow-off')
  for (const height of [1600, 600]) {
    realHeights.set('searchcard', height)
    await act(async () => { deliverResize(cardRow) })
    assert.equal(readerRow.offsetTop - readModelTop(), beforeY, `settled resize to ${height}px must hold the visible message`)
  }
  // Tail follow remains bottom-bound, and another deliberate upward scroll
  // still leaves it after the reader has explicitly returned.
  await act(async () => { listRef.current.scrollToTail() })
  assert.equal(listRef.current.isAtTail(), true)
  const tailRow = document.querySelector('[data-chat-item-key="b59"]') as HTMLElement
  assert.ok(tailRow)
  realHeights.set('b59', 180)
  await act(async () => { deliverResize(tailRow) })
  assert.equal(tailRow.offsetTop + tailRow.offsetHeight - readModelTop(), VIEWPORT_H, 'tail growth must keep the newest message at the bottom')
  await act(async () => {
    scroller.scrollTop -= 100
    scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }))
  })
  assert.equal(listRef.current.isAtTail(), false, 'a deliberate scroll must still move away')

  await act(async () => root.unmount())
  dom.window.close()
})
