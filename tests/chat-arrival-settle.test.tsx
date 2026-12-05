/**
 * Arrivals inside the follow-off settle window must hold the reader still.
 *
 * Skip, 2026-09-29, while working: "someone made the fucking snap to bottom
 * super aggressive so its hard to scroll up. really awful feeling."
 *
 * The anchored list gives a departure past the bottom tolerance a 250ms settle
 * window before committing follow-off, so an ordinary wheel-notch bounce can
 * return on its own. The resize and row-reconcile paths already respect that
 * window (pendingDepartureRef) — but the new-content path did not: any message
 * arriving inside the window called scrollToTail, yanking the reader back and
 * silently cancelling the departure. Under a steady stream of arrivals
 * follow-off could never commit, so scrolling up felt like fighting the list.
 *
 * Renders the real AnchoredChatList in jsdom and drives real scroll events and
 * real item appends through it: an arrival inside the window holds position
 * and follow-off still commits; a bounce back to the bottom keeps following
 * with no transition; an arrival while sitting at the tail still follows.
 * Direction decides, not distance (Skip, 9/29): a 30px scroll up is a
 * departure even inside the wide radius, and a downward glide that reaches
 * the wide region re-engages even stopping short of the exact tail (Skip,
 * 9/30 — demanding a 5px landing stranded every glide that stopped 6px
 * short). A downward glide stopping short OUTSIDE the region still stays
 * off: reaching the region is what makes a glide bottom-bound. And the
 * follow pin holds the bottom (Skip, 10/11: compute bottom to bottom): a
 * tail shrink while following moves the list down with it, so no gap opens
 * below the newest message.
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
const SETTLE_MS = 250 // ANCHORED_FOLLOW_OFF_SETTLE_MS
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
  // observer watches the scroller, card hooks watch card innards). Delivered
  // with an entry per resized row, as the browser delivers them.
  const rowObserverCbs = new Set()
  const scrollerObserverCbs = new Set()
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
      observe(el) {
        if (el?.hasAttribute?.('data-chat-item-key')) rowObserverCbs.add(this._cb)
        else if (el?.classList?.contains?.('fleet-chat-log-anchored')) scrollerObserverCbs.add(this._cb)
      }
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
  const RealBroadcastChannel = globalThis.BroadcastChannel
  if (RealBroadcastChannel) {
    globalThis.BroadcastChannel = class extends RealBroadcastChannel {
      constructor(name) {
        super(name)
        this.unref?.()
      }
    }
  }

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
  let viewportH = VIEWPORT_H
  Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() { return this.classList?.contains('fleet-chat-log-anchored') ? viewportH : 0 },
  })
  Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() {
      if (!this.classList?.contains('fleet-chat-log-anchored')) return 0
      const sensor = this.querySelector?.('.fleet-chat-scroll-sensor')
      return Number.parseFloat(sensor?.style?.height || '0') || 0
    },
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

  // These cases specify whether a gesture happens before or after departure
  // settles. Drive only that timer explicitly: on a loaded host, a single
  // render can exceed 250ms and silently turn an intended bounce into a later
  // return. All other application and React timers run normally.
  const departures = new Map()
  let nextDeparture = -1
  const realWindowTimeout = dom.window.setTimeout.bind(dom.window)
  const realWindowClearTimeout = dom.window.clearTimeout.bind(dom.window)
  dom.window.setTimeout = (callback, delay, ...args) => {
    if (delay !== SETTLE_MS) return realWindowTimeout(callback, delay, ...args)
    const id = nextDeparture--
    departures.set(id, () => callback(...args))
    return id
  }
  dom.window.clearTimeout = id => {
    if (!departures.delete(id)) realWindowClearTimeout(id)
  }

  const scroller = () => document.querySelector('.fleet-chat-log-anchored')
  // modelTop is sensorTop minus the slice translation the component renders.
  const readModelTop = () => {
    const transform = document.querySelector('.fleet-chat-anchored-slice').style.transform
    const match = /translateY\((-?[\d.]+)px\)/.exec(transform || '')
    return scroller().scrollTop - (match ? Number(match[1]) : NaN)
  }
  // A wheel the canvas routes into the list, recorded the way CanvasClipPanel
  // records it before writing the scroll.
  const noteWheel = (deltaX, deltaY) => scroller().__tldaNoteWheelIntent?.(deltaY, 0, deltaX)
  const scrollBy = async (delta) => {
    await act(async () => {
      const el = scroller()
      el.scrollTop = el.scrollTop + delta
      el.dispatchEvent(new dom.window.Event('scroll', { bubbles: true }))
    })
  }
  const fireOnScroller = async (type, init = {}) => {
    await act(async () => {
      scroller().dispatchEvent(Object.assign(new dom.window.Event(type, { bubbles: true }), init))
    })
  }
  const appendRow = async (key, h = ROW_H) => {
    items = [...items, { key }]
    heights.set(key, h)
    await act(async () => { root.render(renderList()) })
  }
  // One commit replacing the whole key list (message lands AND status clears
  // together), with scripted heights for the incoming keys.
  const setItems = async (nextKeys, hmap = {}) => {
    items = nextKeys.map(key => ({ key }))
    for (const [k, h] of Object.entries(hmap)) heights.set(k, h)
    await act(async () => { root.render(renderList()) })
  }
  // Same-items resize through the row observer (no render of ours): the row
  // settles to a new height and the observer reports it, exactly as the
  // browser does when a thinking line clears or a card collapses. The
  // observer coalesces onto rAF (setTimeout 0 here); the sleep flushes it.
  const resizeRowAndFlush = async (key, h) => {
    heights.set(key, h)
    await act(async () => {
      const target = document.querySelector(`[data-chat-item-key="${key}"]`)
      for (const cb of rowObserverCbs) cb(target ? [{ target }] : [])
      await sleep(10)
    })
  }
  // Simulate viewport growing taller (e.g. multi-line composer shrinking back to
  // one line on send). Layout clamps scrollTop to the smaller `scrollHeight -
  // clientHeight` at once. In a browser the ResizeObserver is delivered in the
  // frame of that layout and the clamp's `scroll` event in the next frame, so
  // the list has already re-rendered for the new height when the event lands
  // (`order: 'browser'`). `order: 'scroll-first'` is the reverse order.
  const growViewport = async (deltaPx, { order = 'browser' } = {}) => {
    viewportH += deltaPx
    let clamped = false
    const clamp = () => {
      const el = scroller()
      const nativeMax = Math.max(0, el.scrollHeight - el.clientHeight)
      if (el.scrollTop > nativeMax) {
        el.scrollTop = nativeMax
        clamped = true
      }
    }
    const dispatchScroll = async () => {
      await act(async () => {
        if (clamped) scroller().dispatchEvent(new dom.window.Event('scroll', { bubbles: true }))
      })
    }
    const deliverObserver = async () => {
      await act(async () => {
        const el = scroller()
        for (const cb of scrollerObserverCbs) {
          cb([{
            target: el,
            contentRect: { height: viewportH },
            contentBoxSize: [{ blockSize: viewportH }],
            borderBoxSize: [{ blockSize: viewportH }],
          }])
        }
        await sleep(0)
      })
    }
    clamp()
    if (order === 'scroll-first') {
      await dispatchScroll()
      await deliverObserver()
    } else {
      await deliverObserver()
      await dispatchScroll()
    }
    return clamped
  }
  const quiet = async (ms) => {
    await act(async () => {
      if (ms >= SETTLE_MS) {
        const callbacks = [...departures.values()]
        departures.clear()
        for (const callback of callbacks) callback()
      }
      await sleep(0)
    })
  }
  const unmount = async () => {
    await act(async () => root.unmount())
    dom.window.close()
  }
  return { listRef, transitions, readModelTop, scrollBy, noteWheel, fireOnScroller, appendRow, setItems, resizeRowAndFlush, growViewport, quiet, unmount }
}

test('an arrival inside the follow-off settle window holds position', async () => {
  const list = await mountList()
  try {
    assert.equal(list.listRef.current.isAtTail(), true, 'mount starts following the tail')
    await list.scrollBy(-100) // past the tight follow radius: departure armed, uncommitted
    assert.equal(list.listRef.current.isAtTail(), false)
    const beforeArrival = list.readModelTop()
    await sleep(50) // inside the 250ms settle window
    await list.appendRow('m50-settle-arrival')
    assert.equal(
      list.listRef.current.isAtTail(), false,
      'an arrival inside the settle window must not yank back to the tail',
    )
    assert.equal(list.readModelTop(), beforeArrival, 'the reader content must not move')
    assert.equal(list.transitions.length, 0, 'no follow transition fires while the departure is uncommitted')
    await list.quiet(SETTLE_MS + 100)
    assert.deepEqual(
      list.transitions.map(t => t.following), [false],
      'follow-off still commits once the reader stays away past the window',
    )
  } finally {
    await list.unmount()
  }
})

test('a bounce back to the bottom inside the window keeps following silently', async () => {
  const list = await mountList()
  try {
    await list.scrollBy(-100)
    await list.appendRow('m50-bounce-arrival') // the tail grows 100px mid-bounce
    assert.equal(list.listRef.current.isAtTail(), false, 'the arrival holds the reader, it does not yank')
    await list.scrollBy(200) // back to the NEW tail, inside the window
    assert.equal(list.listRef.current.isAtTail(), true, 'returning to the bottom re-engages follow')
    await list.quiet(SETTLE_MS + 100)
    assert.equal(list.transitions.length, 0, 'a forgiven bounce produces no follow-off/follow-on activity')
    await list.appendRow('m51-still-following')
    assert.equal(list.listRef.current.isAtTail(), true, 'arrivals keep following after the bounce')
  } finally {
    await list.unmount()
  }
})

test('an arrival while sitting at the tail still follows', async () => {
  const list = await mountList()
  try {
    assert.equal(list.listRef.current.isAtTail(), true)
    const beforeArrival = list.readModelTop()
    await list.appendRow('m50-tail-arrival')
    assert.equal(list.listRef.current.isAtTail(), true, 'sitting at the tail follows new arrivals')
    assert.ok(list.readModelTop() > beforeArrival, 'the tail advances past the new row')
    assert.equal(list.transitions.length, 0, 'staying at the tail is not a transition')
  } finally {
    await list.unmount()
  }
})

test('a 30px scroll up is a departure: the arrival holds even inside the wide radius', async () => {
  const list = await mountList()
  try {
    await list.scrollBy(-30) // inside the 40px wide radius, past the tight one
    assert.equal(
      list.listRef.current.isAtTail(), true,
      'positionally still at the bottom (wide radius is cosmetic)',
    )
    const beforeArrival = list.readModelTop()
    await sleep(50) // inside the 250ms settle window
    await list.appendRow('m50-near-arrival')
    assert.equal(list.readModelTop(), beforeArrival, 'a near-tail scroll must not snap back on arrival')
    await list.quiet(SETTLE_MS + 100)
    assert.deepEqual(
      list.transitions.map(t => t.following), [false],
      'staying 30px up commits follow-off: direction decides, not distance',
    )
  } finally {
    await list.unmount()
  }
})

test('a downward glide stopping short outside the bottom region stays off-follow', async () => {
  const list = await mountList()
  try {
    await list.scrollBy(-100)
    await list.quiet(SETTLE_MS + 100)
    assert.deepEqual(list.transitions.map(t => t.following), [false], 'starts committed off-follow')
    await list.scrollBy(40) // downward, stopping 60px short — outside the wide region
    assert.deepEqual(
      list.transitions.map(t => t.following), [false],
      'momentum stopping short outside the region is not an arrival and must not re-follow',
    )
    const beforeArrival = list.readModelTop()
    await list.appendRow('m50-glide-arrival')
    assert.equal(list.readModelTop(), beforeArrival, 'arrivals hold while off-follow')
  } finally {
    await list.unmount()
  }
})

test('a downward glide that reaches the bottom region re-engages follow', async () => {
  // Skip, 2026-09-30: "i scroll down and i cant like hit the bottom, like i
  // have to scroll back up and scroll down again." Re-engage used to demand
  // landing within 5px of the tail, so a glide stopping 6px short stranded
  // follow off with the jump button hidden. A downward gesture that reaches
  // the wide region is bottom-bound and re-engages, even stopping short of
  // the exact tail. The 9/29 yank cannot regress through this: only his hand
  // re-engages, and a dwelling reader sits still.
  const list = await mountList()
  try {
    await list.scrollBy(-100)
    await list.quiet(SETTLE_MS + 100)
    assert.deepEqual(list.transitions.map(t => t.following), [false], 'starts committed off-follow')
    await list.scrollBy(70) // downward, stopping 30px short of the tail
    assert.deepEqual(
      list.transitions.map(t => t.following), [false, true],
      'reaching the bottom region on a downward glide re-engages follow',
    )
    const beforeFollow = list.readModelTop()
    await list.appendRow('m50-following-again')
    assert.ok(list.readModelTop() > beforeFollow, 'arrivals follow again once re-engaged')
    assert.equal(list.listRef.current.isAtTail(), true, 're-engaged at the tail')
  } finally {
    await list.unmount()
  }
})

test('a tail shrink while following keeps the bottom on the bottom', async () => {
  // Following holds the newest message's bottom on the panel's bottom, both
  // ways (Skip, 2026-10-11: compute bottom to bottom). A shrink at the tail
  // moves the list down with it, so no gap opens below the newest message.
  // The one-sided pin this replaces left that gap, and it was the blank strip
  // and the whiteouts (Skip, 10/3: "big blank at the bottom"). The bounce it
  // guarded against came from the thinking row changing height, which it no
  // longer does.
  const list = await mountList()
  try {
    assert.equal(list.listRef.current.isAtTail(), true, 'starts following the tail')
    await list.appendRow('m50-arrival')
    const afterArrival = list.readModelTop()
    // The last row settles shorter with no items change — the row observer
    // reports it, as the browser does when content settles.
    await list.resizeRowAndFlush('m50-arrival', 40)
    assert.ok(list.readModelTop() < afterArrival, 'the list moves down with the shrink')
    assert.equal(list.listRef.current.isAtTail(), true, 'the bottom stays on the bottom: no gap')
    assert.deepEqual(list.transitions.map(t => t.following), [], 'still following: no transition fires')
    await list.appendRow('m51-next')
    assert.ok(list.readModelTop() > afterArrival, 'the next arrival advances down the true tail')
    assert.equal(list.listRef.current.isAtTail(), true, 're-pinned at the tail')
  } finally {
    await list.unmount()
  }
})

test('a shrink-commit while following keeps the bottom on the bottom', async () => {
  // A message landing and a taller row clearing in ONE commit shrink the
  // tail net. Following holds the bottom, so the list lands on the new tail:
  // no gap below the newest message.
  const list = await mountList()
  try {
    assert.equal(list.listRef.current.isAtTail(), true, 'starts following the tail')
    const keys50 = Array.from({ length: 50 }, (_, i) => `m${i}`)
    await list.appendRow('status', 40)
    const afterStatus = list.readModelTop()
    // Message lands (+24) and status clears (-40) in one commit: net -16.
    await list.setItems([...keys50, 'm51-msg'], { 'm51-msg': 24 })
    assert.ok(list.readModelTop() < afterStatus, 'the list lands on the new, lower tail')
    assert.equal(list.listRef.current.isAtTail(), true, 'the bottom stays on the bottom: no gap')
    assert.deepEqual(list.transitions.map(t => t.following), [], 'still following: no transition fires')
    await list.appendRow('m52-next')
    assert.ok(list.readModelTop() > afterStatus, 'the next arrival advances down the true tail')
    assert.equal(list.listRef.current.isAtTail(), true, 're-pinned at the tail')
  } finally {
    await list.unmount()
  }
})

for (const order of ['browser', 'scroll-first']) {
  test(`browser scrollTop clamp when the viewport grows (composer shrink on send) never disengages follow (${order} order)`, async () => {
    // When the sensor ends right at the tail (`sensorTop + viewportHeight`), any
    // increase in the scroller's clientHeight (e.g. a multi-line composer
    // shrinking back to 1 line after sending a message) clamps scrollTop and
    // fires a scroll event with a negative delta. That clamp is not an upward
    // user scroll: auto-follow must stay engaged and subsequent arrivals must
    // still pin to the bottom.
    const list = await mountList()
    try {
      assert.equal(list.listRef.current.isAtTail(), true, 'starts following the tail')
      assert.equal(await list.growViewport(60, { order }), true, 'the growth clamped scrollTop')
      await list.quiet(SETTLE_MS)
      assert.deepEqual(list.transitions.map(t => t.following), [], 'clamped scrollTop did not arm or commit follow-off')
      assert.equal(list.listRef.current.isAtTail(), true, 'stays pinned to the tail after viewport growth')
      const afterGrow = list.readModelTop()
      await list.appendRow('m50-reply')
      assert.ok(list.readModelTop() > afterGrow, 'next arrival still auto-scrolls to the bottom')
      assert.equal(list.listRef.current.isAtTail(), true, 'reply lands at the tail')
    } finally {
      await list.unmount()
    }
  })
}

test('a follow-off snapshot says whether touch or key input preceded it', async () => {
  const list = await mountList()
  try {
    await list.scrollBy(-100)
    await list.quiet(SETTLE_MS)
    const bare = list.transitions.at(-1)?.detail
    assert.equal(bare?.touchAgeMs, null, 'no touch recorded')
    assert.equal(bare?.keyAgeMs, null, 'no key recorded')
    // The scroll that armed the departure, as it was seen then: the snapshot's
    // own geometry is read after the settle, when a clamp has been undone.
    const armed = bare?.departureScroll
    assert.ok(armed, 'the arming scroll is recorded')
    assert.equal(armed.scrollTop, armed.prevSensorTop - 100, 'its own scrollTop, 100px above the sensor before it')
    assert.equal(armed.nativeMax, armed.scrollHeight - armed.clientHeight)
    assert.equal(armed.clampGuard, 'max-not-below-sensor', 'an ordinary scroll up is not a clamp: the extent did not shrink')
    assert.ok(Number.isFinite(armed.ageMs) && armed.ageMs >= 0, 'with its age')
    list.listRef.current.scrollToTail()
    await list.fireOnScroller('touchstart')
    await list.fireOnScroller('keydown', { key: 'PageUp' })
    await list.scrollBy(-100)
    await list.quiet(SETTLE_MS)
    const detail = list.transitions.at(-1)?.detail
    assert.equal(list.transitions.at(-1)?.following, false)
    assert.ok(Number.isFinite(detail?.touchAgeMs) && detail.touchAgeMs >= 0, 'touch age recorded')
    assert.ok(Number.isFinite(detail?.keyAgeMs) && detail.keyAgeMs >= 0, 'key age recorded')
    assert.equal(detail?.key, 'PageUp')
  } finally {
    await list.unmount()
  }
})

// A sideways trackpad pan over the chat (measured in the real app: deltaX +30,
// deltaY -3, twenty wheels) scrolled the list 2px per wheel and turned follow
// off, so arrivals piled below the panel while the reader was moving panels.
for (const [label, deltaX, departs] of [['a horizontal pan', 30, false], ['the same scroll from a vertical wheel', 0, true]]) {
  test(`${label} over a following list ${departs ? 'leaves' : 'does not leave'} the bottom`, async () => {
    const list = await mountList()
    try {
      assert.equal(list.listRef.current.isAtTail(), true, 'starts following the tail')
      for (let i = 0; i < 20; i++) {
        list.noteWheel(deltaX, -3)
        await list.scrollBy(-2)
      }
      await list.quiet(SETTLE_MS)
      assert.deepEqual(list.transitions.map(t => t.following), departs ? [false] : [], departs ? 'a vertical scroll up departs' : 'a pan does not depart')
      if (!departs) {
        await list.appendRow('m50-after-pan')
        assert.equal(list.listRef.current.isAtTail(), true, 'the next arrival lands at the tail')
      }
    } finally {
      await list.unmount()
    }
  })
}
