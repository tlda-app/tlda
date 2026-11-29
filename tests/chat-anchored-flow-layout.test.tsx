/**
 * Chat rows lay out in flow; estimated sizes live only in offscreen spacers.
 *
 * The anchored list used to absolutely position every row at a start summed
 * from measured-or-80px heights. Any height held above reality — a short row
 * sitting at the 80px default, a resolved activity row keeping a stale tall
 * height — pushed every start below it too low, accumulating from the origin,
 * until a tall thread painted onto the screen from truly offscreen. Static,
 * no input, nothing moving under the eye: the frame itself was wrong.
 *
 * So visible rows carry no computed position at all. They render in normal
 * flow at true heights; the model sums touch only the two spacers bracketing
 * the rendered window. A wrong estimate then shifts the window uniformly
 * instead of warping rows against each other, and measurement corrects it
 * without moving any visible row.
 *
 * This test renders AnchoredChatList and reads the resulting DOM: no inline
 * transform on any row, spacers present carrying exactly the model sums. Both
 * fail against the hand-positioned layout.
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

test('anchored chat rows render in flow with model sums confined to spacers', async () => {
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
  const RealBroadcastChannel = globalThis.BroadcastChannel
  if (RealBroadcastChannel) {
    globalThis.BroadcastChannel = class extends RealBroadcastChannel {
      constructor(name: string) {
        super(name)
        ;(this as any).unref?.()
      }
    }
  }

  // Thirty short rows, one tall thread, five more shorts. Shorts are 26px of
  // real content against the 80px default — the overestimate that used to push
  // the thread's bottom too low.
  const items = [
    ...Array.from({ length: 30 }, (_, i) => ({ key: `s${i}` })),
    { key: 'thread' },
    ...Array.from({ length: 5 }, (_, i) => ({ key: `e${i}` })),
  ]
  const realHeights = new Map<string, number>()
  for (const item of items) realHeights.set(item.key, item.key === 'thread' ? 1500 : 26)

  // Every measured key, recorded where the component reads it: reconcile learns
  // a row's height from getBoundingClientRect, so the mock's reader set IS the
  // component's height map — including rows from transient windows the settled
  // DOM no longer shows.
  const seen = new Set<string>()
  // jsdom does no layout: report the scripted truth per row. offsetTop answers
  // the cumulative real heights above, which is what flow layout produces.
  Object.defineProperty(dom.window.Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: Element) {
      const key = this.getAttribute?.('data-chat-item-key') ?? ''
      const h = realHeights.get(key) ?? 0
      if (h > 0) seen.add(key)
      return { x: 0, y: 0, top: 0, left: 0, bottom: h, right: 400, width: 400, height: h, toJSON: () => ({}) }
    },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) { return this.classList?.contains('fleet-chat-log-anchored') ? VIEWPORT_H : 0 },
  })
  // A browser holds scrollTop inside the scroll range, which ends at the
  // sensor's height; jsdom keeps whatever is assigned. Clamp as the browser
  // does, so a scroll past the bottom lands at the bottom.
  const nativeScrollTop = Object.getOwnPropertyDescriptor(dom.window.Element.prototype, 'scrollTop')!
  Object.defineProperty(dom.window.Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) { return nativeScrollTop.get!.call(this) },
    set(this: Element, value: number) {
      const sensor = this.classList?.contains('fleet-chat-log-anchored')
        ? this.querySelector<HTMLElement>('.fleet-chat-scroll-sensor')
        : null
      const extent = sensor ? Number.parseFloat(sensor.style.height) : Number.NaN
      const max = Number.isFinite(extent) ? Math.max(0, extent - VIEWPORT_H) : Number.POSITIVE_INFINITY
      nativeScrollTop.set!.call(this, Math.max(0, Math.min(value, max)))
    },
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
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { AnchoredChatList } = await import('../src/shapes/FleetChatShape.tsx')

  const expectedSpacers = () => {
    const rendered = [...document.querySelectorAll('.fleet-chat-anchored-slice .chat-row-wrap')]
      .map(el => el.getAttribute('data-chat-item-key') ?? '')
    assert.ok(rendered.length > 0, 'the window must render some rows')
    const modelHeight = (key: string) => seen.has(key) ? (realHeights.get(key) ?? ESTIMATE) : ESTIMATE
    const first = items.findIndex(item => item.key === rendered[0])
    const last = items.findIndex(item => item.key === rendered[rendered.length - 1])
    let top = 0
    for (let i = 0; i < first; i++) top += modelHeight(items[i].key)
    let bottom = 0
    for (let i = last + 1; i < items.length; i++) bottom += modelHeight(items[i].key)
    return { top, bottom }
  }
  const assertFlowContract = () => {
    const rows = [...document.querySelectorAll('.fleet-chat-anchored-slice .chat-row-wrap')] as HTMLElement[]
    assert.ok(rows.length > 0, 'the window must render some rows')
    for (const row of rows) {
      assert.equal(
        row.style.transform, '',
        `row ${row.getAttribute('data-chat-item-key')} must carry no computed position (flow, not translateY)`,
      )
    }
    const expected = expectedSpacers()
    const top = document.querySelector('[data-anchor-spacer="top"]') as HTMLElement | null
    const bottom = document.querySelector('[data-anchor-spacer="bottom"]') as HTMLElement | null
    assert.ok(top, 'a top spacer must carry the model heights above the window')
    assert.ok(bottom, 'a bottom spacer must carry the model heights below the window')
    assert.equal(top.style.height, `${expected.top}px`, 'top spacer carries exactly the model sum above')
    assert.equal(bottom.style.height, `${expected.bottom}px`, 'bottom spacer carries exactly the model sum below')
  }

  let followingTail = true
  const root = createRoot(document.getElementById('root')!)
  const renderList = (listItems: { key: string }[]) => createElement(AnchoredChatList as any, {
    items: listItems,
    resetKey: 'flow-test',
    renderItem: (item: { key: string }) => createElement('div', { className: 'test-row-body' }, item.key),
    onStartReached: () => false,
    onTailModeChange: (next: boolean) => { followingTail = next },
    initialHistoryWindow: 5,
  })
  await act(async () => {
    root.render(renderList(items))
  })
  assertFlowContract()

  // Off the tail, where the reader lives: scroll up and the contract holds in
  // the new window too.
  const scroller = document.querySelector('.fleet-chat-log-anchored') as HTMLElement
  await act(async () => {
    scroller.scrollTop = 10_000_000 - 2000
    scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }))
  })
  assertFlowContract()

  // Wait past the 250ms departure settle window so follow-off commits cleanly.
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 300))
  })

  // Screen coordinate of a rendered row in the viewport:
  // sliceTransformY + topSpacerHeight + flowOffsetWithinRenderedWindow - scroller.scrollTop
  const screenYOf = (targetKey: string) => {
    const slice = document.querySelector('.fleet-chat-anchored-slice') as HTMLElement
    const topSpacer = document.querySelector('[data-anchor-spacer="top"]') as HTMLElement
    const match = slice.style.transform.match(/translateY\(([-\d.]+)px\)/)
    assert.ok(match, `expected translateY on slice, got ${slice.style.transform}`)
    const translateY = Number(match[1])
    const spacerH = Number(topSpacer.style.height.replace('px', ''))
    const rendered = [...document.querySelectorAll('.fleet-chat-anchored-slice .chat-row-wrap')]
      .map(el => el.getAttribute('data-chat-item-key') ?? '')
    const idx = rendered.indexOf(targetKey)
    assert.ok(idx >= 0, `expected ${targetKey} to remain rendered in viewport`)
    let flowAbove = 0
    for (let i = 0; i < idx; i++) flowAbove += realHeights.get(rendered[i]) ?? 0
    return translateY + spacerH + flowAbove - scroller.scrollTop
  }

  // Park the reader off-tail (follow-off committed) with 'e0' visible on screen
  // and a tall trailing status/card row 'e4' extending below the viewport, then:
  //   1. shrink 'e4' below the reader so tailTop drops below modelTop;
  //   2. remove trailing 'e4' and append 'e5' while modelTop sits above tailTop;
  //   3. re-key the straddling anchor row ('thread' -> 'thread-db', like tmp -> db).
  // Nothing visible on the reader's screen may move in any of the three cases.
  assert.equal(followingTail, false, 'departure settle must commit follow-off')
  // Return to the tail with a tall trailing status/card row ('e4' = 400px) so 'e4'
  // is measured, then scroll up 150px and let follow-off settle cleanly.
  realHeights.set('e4', 400)
  await act(async () => {
    scroller.scrollTop = scroller.scrollTop + 5000
    scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }))
  })
  await act(async () => {
    root.render(renderList([...items]))
  })
  assert.equal(followingTail, true, 'returned to tail with e4 measured at 400px')
  await act(async () => {
    scroller.scrollTop = scroller.scrollTop - 150
    scroller.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }))
  })
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 300))
  })
  assert.equal(followingTail, false, 'reader is parked 150px above bottom with follow-off committed')
  const baselineE0Y = screenYOf('e0')
  assert.ok(baselineE0Y > 0 && baselineE0Y < VIEWPORT_H, `expected e0 inside viewport, got ${baselineE0Y}`)

  // 1. Shrink row 'e4' below the reader (400px -> 26px) so tailTop drops below modelTop
  // without any viewport resize.
  realHeights.set('e4', 26)
  await act(async () => {
    root.render(renderList([...items]))
  })
  assert.equal(
    Math.round(screenYOf('e0') * 10) / 10,
    Math.round(baselineE0Y * 10) / 10,
    'shrinking content below the reader while off-tail must not clamp modelTop or shift visible content',
  )

  // 2. Remove trailing item 'e4' (like ThinkingStatus clearing) and append 'e5'
  // while modelTop sits above the shrunk tailTop: must neither clamp to tailTop nor jump to 0.
  const afterStatusClear = [...items.slice(0, -1), { key: 'e5' }]
  realHeights.set('e5', 26)
  items.splice(0, items.length, ...afterStatusClear)
  await act(async () => {
    root.render(renderList(afterStatusClear))
  })
  assert.equal(
    Math.round(screenYOf('e0') * 10) / 10,
    Math.round(baselineE0Y * 10) / 10,
    'trailing status removal / message arrival while off-tail must hold visible content completely still',
  )

  // 3. Replace the straddling anchor row ('thread' -> 'thread-db', 1500px) so anchorOffset > 0
  // while the old anchor key disappears: must anchor off the surviving predecessor without double-adding offset.
  realHeights.set('thread-db', 1500)
  const afterRekey = items.map(item => item.key === 'thread' ? { key: 'thread-db' } : item)
  items.splice(0, items.length, ...afterRekey)
  await act(async () => {
    root.render(renderList(afterRekey))
  })
  assert.equal(
    Math.round(screenYOf('e0') * 10) / 10,
    Math.round(baselineE0Y * 10) / 10,
    're-keying the straddling anchor row while off-tail must not double-add anchorOffset',
  )

  await act(async () => root.unmount())
  dom.window.close()
})
