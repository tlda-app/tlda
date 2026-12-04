// The HUD panel chrome does not re-measure for churn that cannot change it,
// and does not re-copy the panel's custom properties on every measure.
//
// In Skip's profile of a canvas pan (build 9c25c8b23) FleetPanelChrome's
// measure() was 7% of the in-pan samples: it ran on inline-style writes to
// <html>/<body> and on every pointerover/pointerout inside the panel — every
// chat row the pointer crossed — and each run copied every custom property.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

registerHooks({ load(url, context, next) {
  if (url.includes('/node_modules/tldraw/')) return { format: 'module', shortCircuit: true, source: 'export const useValue = (_, fn) => fn()' }
  if (url.endsWith('/src/shapes/fleet-maximize.ts')) return { format: 'module', shortCircuit: true, source: 'export const maximizedFleetPanel={get:()=>null}; export const maximizeFleetPanel=()=>{}; export const restoreFleetPanel=()=>{}; export const lockMaximizedFleetSize=()=>{}' }
  if (url.endsWith('/src/shapes/fleet-utils.ts')) return { format: 'module', shortCircuit: true, source: 'export const selectFleetShapeForLayout=()=>{}' }
  return next(url, context)
} })

test('HUD chrome measures for its own state, not for document or row churn', async () => {
  const dom = new JSDOM(`<!doctype html>
    <div id="outer" class="tl-container"><div class="tl-canvas__in-front">
      <div class="fleet-hud-wrap">
        <div id="root" class="fleet-shape fleet-chat-shape" style="font:14px serif;color:rgb(20,30,40);--panel-tone:.7"></div>
      </div>
    </div></div>`)
  dom.window.HTMLElement.prototype.getClientRects = () => [new dom.window.DOMRect(0, 0, 18, 54)] as unknown as DOMRectList
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => new dom.window.DOMRect(48, 72, 18, 54)
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetWidth: { get: () => 18 }, offsetHeight: { get: () => 54 },
  })
  let styleReads = 0
  class Observer { observe() {} unobserve() {} disconnect() {} }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver, Element: dom.window.Element, Node: dom.window.Node,
    ResizeObserver: Observer, IntersectionObserver: Observer, IS_REACT_ACT_ENVIRONMENT: true,
    getComputedStyle: (element: Element) => { styleReads++; return dom.window.getComputedStyle(element) },
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(fn, 0), cancelAnimationFrame: (id: number) => clearTimeout(id),
  })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement: h } = React
  const { createRoot } = await import('react-dom/client')
  const { FleetPanelButtonGroup } = await import('../src/shapes/FleetPanelChrome')
  const editor = { getContainer: () => document.getElementById('outer')!, deleteShapes: () => {} }
  const root = createRoot(document.getElementById('root')!)
  await act(async () => root.render(h(React.Fragment, null,
    h(FleetPanelButtonGroup, { editor: editor as never, shape: { id: 'shape:test' } as never }),
    h('div', { className: 'fleet-chat-body' }, h('div', { className: 'fleet-chat-log' },
      ...Array.from({ length: 4 }, (_, i) => h('div', { key: i, className: 'chat-row-wrap', 'data-chat-item-key': `m${i}` }, h('span', null, `row ${i}`))))),
    h('div', { className: 'fleet-chat-input' }),
  )))
  const strip = document.querySelector<HTMLElement>('[data-fleet-chrome-owner]')!
  assert.ok(strip, 'the chrome must portal into the HUD context')
  const context = strip.parentElement!
  assert.equal(context.style.getPropertyValue('--panel-tone'), '.7', 'the panel\'s custom properties reach the portaled chrome')

  let propertyCopies = 0
  const setProperty = context.style.setProperty.bind(context.style)
  context.style.setProperty = (name: string, value: string | null, priority?: string) => {
    if (name.startsWith('--')) propertyCopies++
    setProperty(name, value, priority)
  }
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })

  // 1. Inline-style writes on <html> and <body> during a gesture.
  let before = styleReads
  await act(async () => {
    document.documentElement.style.setProperty('--zone-width', '120px')
    document.body.style.cursor = 'grabbing'
    document.documentElement.style.userSelect = 'none'
  })
  await flush()
  console.log(`html/body style churn: style reads=${styleReads - before}`)
  assert.equal(styleReads - before, 0, 'document inline-style churn must not measure the chrome')

  // 2. The pointer crossing rows inside the chat log.
  const rows = [...document.querySelectorAll('.fleet-chat-log [data-chat-item-key]')]
  before = styleReads
  await act(async () => {
    for (let i = 1; i < rows.length; i++) {
      rows[i - 1].dispatchEvent(new dom.window.MouseEvent('pointerout', { bubbles: true, relatedTarget: rows[i] }))
      rows[i].dispatchEvent(new dom.window.MouseEvent('pointerover', { bubbles: true, relatedTarget: rows[i - 1] }))
    }
  })
  await flush()
  console.log(`row-to-row pointer churn: style reads=${styleReads - before}`)
  assert.equal(styleReads - before, 0, 'moving between chat rows must not measure the chrome')

  // 3. A geometry measure does not re-copy the custom properties.
  before = styleReads
  propertyCopies = 0
  await act(async () => { dom.window.dispatchEvent(new dom.window.Event('scroll')) })
  await flush()
  console.log(`scroll measure: style reads=${styleReads - before} custom-property copies=${propertyCopies}`)
  assert.ok(styleReads - before > 0, 'a scroll must still measure the chrome')
  assert.equal(propertyCopies, 0, 'a geometry measure must not re-copy custom properties')

  const oneMeasure = styleReads - before

  // 4. Events in separate tasks between two frames measure once, in the frame.
  // Each event used to schedule its own microtask measure: a forced layout per
  // event, which made this measure a top main-thread hot spot in Skip's profiles.
  const frames: FrameRequestCallback[] = []
  const realFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = (fn: FrameRequestCallback) => frames.push(fn)
  before = styleReads
  for (let i = 0; i < 4; i++) {
    await act(async () => { dom.window.dispatchEvent(new dom.window.Event(i % 2 ? 'scroll' : 'resize')) })
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  const beforeFrame = styleReads - before
  await act(async () => { for (const fn of frames.splice(0)) fn(0) })
  globalThis.requestAnimationFrame = realFrame
  console.log(`four events, one frame: style reads before the frame=${beforeFrame}, after=${styleReads - before} (one measure=${oneMeasure})`)
  assert.equal(beforeFrame, 0, 'no measure runs between frames')
  assert.ok(styleReads - before <= oneMeasure + 2, 'the frame measures once for all four events')

  // Positive controls: what the chrome does depend on still reaches it.
  const input = document.querySelector('.fleet-chat-input')!
  before = styleReads
  await act(async () => {
    rows[0].dispatchEvent(new dom.window.MouseEvent('pointerout', { bubbles: true, relatedTarget: input }))
    input.dispatchEvent(new dom.window.MouseEvent('pointerover', { bubbles: true, relatedTarget: rows[0] }))
  })
  await flush()
  assert.ok(styleReads - before > 0, 'leaving the chat log for the rest of the panel must measure the chrome')
  await act(async () => { document.getElementById('root')!.style.setProperty('--panel-tone', '.3') })
  await flush()
  assert.equal(context.style.getPropertyValue('--panel-tone'), '.3', 'a changed panel property is copied again')
  before = styleReads
  await act(async () => { document.body.classList.add('fleet-hud-open') })
  await flush()
  assert.ok(styleReads - before > 0, 'a document class change must still measure the chrome')

  // 5. Transient pan/scroll classes on <html> and <body> do not measure chrome.
  before = styleReads
  await act(async () => {
    document.documentElement.classList.add('is-scrolling')
    document.body.classList.add('tlda-pan-mode')
  })
  await flush()
  await act(async () => {
    document.documentElement.classList.remove('is-scrolling')
    document.body.classList.remove('tlda-pan-mode')
  })
  await flush()
  assert.equal(styleReads - before, 0, 'is-scrolling and tlda-pan-mode class toggles must not measure chrome')

  // 6. Ancestor transform/geometry style churn does not re-copy custom properties,
  // while custom-property changes on an ancestor still propagate.
  const hudWrap = document.querySelector<HTMLElement>('.fleet-hud-wrap')!
  propertyCopies = 0
  await act(async () => { hudWrap.style.transform = 'translate(12px, 34px)' })
  await flush()
  assert.equal(propertyCopies, 0, 'ancestor transform style change must not re-copy custom properties')

  // 7. html.mousemove toggle skips custom-property re-copies, and skips hidden unhovered panels.
  propertyCopies = 0
  await act(async () => { document.documentElement.classList.add('mousemove') })
  await flush()
  assert.equal(propertyCopies, 0, 'html.mousemove toggle must not re-copy custom properties')
  await act(async () => { document.getElementById('root')!.style.opacity = '0' })
  await flush()
  before = styleReads
  await act(async () => { document.documentElement.classList.remove('mousemove') })
  await flush()
  await act(async () => { document.documentElement.classList.add('mousemove') })
  await flush()
  assert.equal(styleReads - before, 0, 'html.mousemove toggle must skip unhovered hidden chrome')

  await act(async () => root.unmount())
  dom.window.close()
})

test('HUD chrome shares getComputedStyle reads for common ancestors across panels in one frame', async () => {
  const dom = new JSDOM(`<!doctype html>
    <div id="outer" class="tl-container"><div class="tl-canvas__in-front">
      <div class="fleet-hud-wrap">
        <div id="root1" class="fleet-shape fleet-chat-shape"></div>
        <div id="root2" class="fleet-shape fleet-chat-shape"></div>
      </div>
    </div></div>`)
  dom.window.HTMLElement.prototype.getClientRects = () => [new dom.window.DOMRect(0, 0, 18, 54)] as unknown as DOMRectList
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => new dom.window.DOMRect(48, 72, 18, 54)
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetWidth: { get: () => 18 }, offsetHeight: { get: () => 54 },
  })
  const readsByEl = new Map<Element, number>()
  class Observer { observe() {} unobserve() {} disconnect() {} }
  const frames: FrameRequestCallback[] = []
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver, Element: dom.window.Element, Node: dom.window.Node,
    ResizeObserver: Observer, IntersectionObserver: Observer, IS_REACT_ACT_ENVIRONMENT: true,
    getComputedStyle: (element: Element) => {
      readsByEl.set(element, (readsByEl.get(element) || 0) + 1)
      return dom.window.getComputedStyle(element)
    },
    requestAnimationFrame: (fn: FrameRequestCallback) => frames.push(fn),
    cancelAnimationFrame: () => {},
  })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement: h } = React
  const { createRoot } = await import('react-dom/client')
  const { FleetPanelButtonGroup } = await import('../src/shapes/FleetPanelChrome')
  const editor = { getContainer: () => document.getElementById('outer')!, deleteShapes: () => {} }
  const r1 = createRoot(document.getElementById('root1')!)
  const r2 = createRoot(document.getElementById('root2')!)
  await act(async () => {
    r1.render(h(FleetPanelButtonGroup, { editor: editor as never, shape: { id: 'shape:p1' } as never }))
    r2.render(h(FleetPanelButtonGroup, { editor: editor as never, shape: { id: 'shape:p2' } as never }))
  })
  readsByEl.clear()
  await act(async () => { dom.window.dispatchEvent(new dom.window.Event('scroll')) })
  await act(async () => { for (const fn of frames.splice(0)) fn(0) })
  const hudWrap = document.querySelector('.fleet-hud-wrap')!
  const host = document.querySelector('.tl-canvas__in-front')!
  assert.equal(readsByEl.get(hudWrap), 1, 'shared .fleet-hud-wrap computed style is read once per frame across all panels')
  assert.equal(readsByEl.get(host), 1, 'shared .tl-canvas__in-front computed style is read once per frame across all panels')
  await act(async () => { r1.unmount(); r2.unmount() })
  dom.window.close()
})
