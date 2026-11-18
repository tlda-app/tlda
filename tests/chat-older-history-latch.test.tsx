/**
 * Scrolling up asks for older history once per arrival at the top: the latch
 * that stops a request storm resets when the first rendered row changes. A page
 * holding only events the panel does not render (agent diagnostics in a human
 * reader's chat, quiet DM traffic) changes no rendered row, so the latch stayed
 * set and a reader at the top could never ask for anything older again.
 *
 * The buffer's boundary moves whatever renders. This test holds the rendered
 * rows fixed, moves the boundary as an older page would, and counts requests.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

// The component imports its stylesheet the way the bundler expects. Node has
// no loader for that, so stand one in: the test is about the rendered DOM,
// not the styling, and without this the import fails before any assertion.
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

const ESTIMATE = 80
const VIEWPORT_H = 600

test('an older page that renders nothing new still lets a reader at the top ask for more', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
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
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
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

  // Few short rows: the list is shorter than the viewport, so the mount lands
  // at the top and the first request fires there.
  const items = Array.from({ length: 4 }, (_, i) => ({ key: `r${i}` }))
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      const h = this.getAttribute?.('data-chat-item-key') ? 26 : 0
      return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log-anchored') ? VIEWPORT_H : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.getAttribute?.('data-chat-item-key') ? 26 : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      const at = items.findIndex(item => item.key === this.getAttribute?.('data-chat-item-key'))
      return at < 0 ? 0 : at * 26
    },
  })

  const React = await import('react')
  ;(globalThis as any).React = React
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { AnchoredChatList } = await import('../src/shapes/FleetChatShape.tsx')

  const requests: number[] = []
  const props = (historyBoundary: string) => ({
    items,
    resetKey: 'history-latch-test',
    renderItem: (item: { key: string }) => createElement('div', null, item.key),
    onStartReached: (window: number) => { requests.push(window); return true },
    initialHistoryWindow: 5,
    historyBoundary,
  })
  const root = createRoot(document.getElementById('root')!)
  await act(async () => { root.render(createElement(AnchoredChatList as any, props('2026-11-13T10:00:00.000Z'))) })
  // The list is shorter than the panel, so the reader sits at the hard top,
  // where a further upward gesture moves nothing and re-evaluates nothing.
  const afterMount = requests.length

  // An older page arrives holding only unrendered events: same rows, older boundary.
  await act(async () => { root.render(createElement(AnchoredChatList as any, props('2026-11-13T09:00:00.000Z'))) })
  assert.equal(requests.length, afterMount + 1, 'the arrival of an older page lets the reader at the top ask for the next one')

  // And again for the page after that: each older page re-arms exactly once.
  await act(async () => { root.render(createElement(AnchoredChatList as any, props('2026-11-13T08:00:00.000Z'))) })
  assert.equal(requests.length, afterMount + 2, 'every older page re-arms the request')

  // A rerender with the boundary unchanged asks for nothing: no request storm.
  await act(async () => { root.render(createElement(AnchoredChatList as any, props('2026-11-13T08:00:00.000Z'))) })
  assert.equal(requests.length, afterMount + 2, 'an unchanged boundary does not ask again')

  await act(async () => root.unmount())
})

test('a panel opened on an empty buffer pages from the first boundary it is given', async () => {
  const React = await import('react')
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { AnchoredChatList } = await import('../src/shapes/FleetChatShape.tsx')

  // Filtering to a DM clears the buffer: no rows, no boundary. The mount-time
  // request has nothing to ask from, so it issues nothing.
  const requests: number[] = []
  let boundary: string | null = null
  const props = (rows: { key: string }[]) => ({
    items: rows,
    resetKey: 'first-boundary-test',
    renderItem: (item: { key: string }) => createElement('div', null, item.key),
    onStartReached: (window: number) => { requests.push(window); return boundary !== null },
    initialHistoryWindow: 5,
    historyBoundary: boundary,
  })
  const root = createRoot(document.getElementById('root')!)
  await act(async () => { root.render(createElement(AnchoredChatList as any, props([]))) })
  const afterMount = requests.length

  // The first page arrives and does not fill the viewport — here it held
  // nothing renderable, only the server's cursor. Nobody can scroll a list
  // with nothing in it, so the panel must ask for the next page by itself.
  boundary = '2026-11-13T10:00:00.000Z'
  await act(async () => { root.render(createElement(AnchoredChatList as any, props([]))) })
  assert.equal(requests.length, afterMount + 1, 'the first boundary re-arms the request')

  // A genuinely empty conversation ends: no boundary change, no request.
  await act(async () => { root.render(createElement(AnchoredChatList as any, props([]))) })
  assert.equal(requests.length, afterMount + 1, 'nothing more is asked once the boundary stops moving')

  await act(async () => root.unmount())
})

test('departing the tail requests older rows only after the buffer stops trimming them', async () => {
  const { act, createElement, createRef } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { AnchoredChatList } = await import('../src/shapes/FleetChatShape.tsx')
  const items = Array.from({ length: 100 }, (_, i) => ({ key: `departure-${i}` }))
  Object.defineProperty(window.HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      let top = 0
      for (let el = this.previousElementSibling as HTMLElement | null; el; el = el.previousElementSibling as HTMLElement | null) {
        top += el.hasAttribute('data-chat-item-key') ? 26 : Number.parseFloat(el.style.height) || 0
      }
      return top
    },
  })
  let pinned = true
  const requests: boolean[] = []
  const ref = createRef<any>()
  const root = createRoot(document.getElementById('root')!)
  await act(async () => root.render(createElement(AnchoredChatList as any, {
    ref, items, resetKey: 'departure-test',
    renderItem: (item: { key: string }) => createElement('div', null, item.key),
    historyBoundary: '2026-11-18T03:10:37.274Z',
    onTailModeChange: (tail: boolean) => { pinned = tail },
    // A fast reply while pinned would immediately lose its older rows to the
    // tail trim. Its boundary stays unchanged, so it cannot re-arm the latch.
    onStartReached: () => { requests.push(pinned); return true },
  })))
  for (let i = 0; i < 6; i++) {
    await act(async () => ref.current.scrollToTail())
    if (ref.current.isAtTail()) break
  }
  assert.equal(ref.current.isAtTail(), true, 'control starts at the tail')
  requests.length = 0
  const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
  await act(async () => {
    scroller.scrollTop -= 100_000
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
  })
  assert.equal(ref.current.isAtTail(), false, `gesture leaves the tail: sensor=${scroller.scrollTop}, rows=${scroller.innerHTML.slice(0,200)}`)
  assert.equal(pinned, true, 'the existing departure settle delay is preserved')
  assert.deepEqual(requests, [], 'do not fetch rows while the departure still trims them')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
  assert.equal(pinned, false)
  assert.deepEqual(requests, [false], 'settling departure re-arms history even with an unchanged boundary')

  for (let i = 0; i < 6; i++) {
    await act(async () => ref.current.scrollToTail())
    if (ref.current.isAtTail()) break
  }
  requests.length = 0
  await act(async () => {
    scroller.scrollTop -= 100_000
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    ref.current.scrollToTail()
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)) })
  assert.equal(pinned, true, 'a bounce back to the tail still cancels departure')
  assert.deepEqual(requests, [], 'the cancelled departure does not request history later')

  await act(async () => {
    scroller.scrollTop -= 100_000
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    assert.equal(ref.current.scrollToKey('departure-0'), true)
  })
  assert.equal(pinned, false, 'a directed jump can leave follow during the settle')
  assert.deepEqual(requests, [false], 'the directed jump also fetches after unpinning')
  await act(async () => root.unmount())
})
