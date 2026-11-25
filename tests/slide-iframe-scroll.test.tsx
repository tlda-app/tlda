import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Isolate the component's input routing from deck discovery and the registry.
registerHooks({ load(url, context, next) {
  // Reading requests use the injected server config. These document input
  // tests do not open a reading or start its network client.
  if (url.endsWith('/src/leanReadingRequest.ts')) return { format: 'module', shortCircuit: true, source: 'export const requestReading = () => { throw Error("unexpected reading request") }' }
  if (url.endsWith('/src/slideFramePlace.ts')) return { format: 'module', shortCircuit: true, source: `
    export const initialSrc = frame => frame.srcDoc ? null : frame.path;
    export const frameSrc = path => path;
    export const placeElement = () => null;
    export const placeStep = () => 0;
    export const showLinePlace = () => {};
    export const slidePlaceLabel = () => 'Document preview';
  ` }
  return next(url, context)
} })

test('section wheels scroll the frame while preserving the parent click surface', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { SlideIframePreview } = await import('../src/overlays/SlideIframePreview')
  const root = createRoot(document.getElementById('root')!)
  const section = { mode: 'section' as const, path: '/docs/example/page.html#heading', href: '', at: null,
    place: { kind: 'slide' as const, slideId: 'heading' } }
  const render = async (frame: typeof section & { srcDoc?: string; markdownSource?: { path: string } }, width = 650) => {
    await act(async () => root.render(createElement(SlideIframePreview, { frame, width, height: 450 })))
    const wrapper = document.querySelector('.annotation-viewer-slide-frame') as HTMLElement
    const iframe = wrapper.querySelector('iframe')!
    return { wrapper, iframe }
  }
  try {
    const { wrapper, iframe } = await render(section)
    const doc = iframe.contentDocument!
    doc.open()
    doc.write('<!doctype html><html><body></body></html>')
    doc.close()
    doc.body.style.lineHeight = '20px'
    const scroller = doc.documentElement
    Object.defineProperty(doc, 'scrollingElement', { value: scroller })
    Object.defineProperty(iframe, 'clientWidth', { value: 650 })
    Object.defineProperty(iframe, 'clientHeight', { value: 450 })
    let y = 200
    Object.defineProperty(scroller, 'scrollTop', { get: () => y, set: v => { y = Math.max(0, Math.min(2000, v)) } })
    let escapedWheels = 0, parentClicks = 0
    document.body.addEventListener('wheel', () => escapedWheels++)
    document.body.addEventListener('click', () => parentClicks++)
    const wheel = (deltaY: number, deltaMode = 0, deltaX = 0) => {
      const event = new dom.window.WheelEvent('wheel', { deltaY, deltaX, deltaMode, bubbles: true, cancelable: true })
      wrapper.dispatchEvent(event)
      return event
    }
    assert.equal(wheel(100).defaultPrevented, true)
    assert.equal(y, 300, 'the current heading is the starting point, not a reset to the top')
    wheel(3, 1)
    assert.equal(y, 360, 'line deltas use the rendered line height')
    wheel(1, 2)
    assert.equal(y, 810, 'page deltas use the frame viewport')
    wheel(5000)
    assert.equal(y, 2000)
    wheel(-5000)
    assert.equal(y, 0)
    wheel(-100)
    wheel(0, 0, 80)
    assert.equal(scroller.scrollLeft, 80)
    const fence = doc.body.appendChild(doc.createElement('pre'))
    const code = fence.appendChild(doc.createElement('code'))
    Object.defineProperties(fence, { clientWidth: { value: 200 }, scrollWidth: { value: 1000 } })
    iframe.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 650, 450)
    doc.elementFromPoint = () => code
    wheel(0, 0, 20)
    assert.equal(fence.scrollLeft, 0, 'a non-Markdown section keeps its own scrolling')
    doc.body.setAttribute('data-tlda-markdown', '')
    wheel(0, 0, 96)
    assert.equal(fence.scrollLeft, 96, 'a linked Markdown section scrolls its own code fence')
    assert.equal(scroller.scrollLeft, 100)
    assert.equal(escapedWheels, 0, 'wheel edges cannot pan the workspace')
    assert.equal(iframe.style.pointerEvents, 'none', 'content links cannot consume the pin click')
    wrapper.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    assert.equal(parentClicks, 1)
    scroller.scrollTop = 600
    await render(section, 700)
    assert.equal(wrapper.querySelector('iframe'), iframe, 'resize retains the frame and reading position')
    assert.equal(y, 600)
    await act(async () => root.unmount())
    wheel(100)
    assert.equal(y, 600, 'unmount removes the native listener')
  } finally { dom.window.close() }
})

test('only static Markdown gets parent access; slides keep their existing sandbox and input', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { SlideIframePreview } = await import('../src/overlays/SlideIframePreview')
  const root = createRoot(document.getElementById('root')!)
  const base = { mode: 'section' as const, path: '', href: '', at: null,
    place: { kind: 'slide' as const, slideId: '' }, srcDoc: '<p>Markdown</p>' }
  try {
    await act(async () => root.render(createElement(SlideIframePreview, {
      frame: { ...base, markdownSource: { path: 'notes.md' } }, width: 650, height: 450,
    })))
    const preview = document.querySelector('iframe')!
    assert.equal(preview.getAttribute('sandbox'), 'allow-same-origin')
    preview.getBoundingClientRect = () => new dom.window.DOMRect(10, 20, 325, 225)
    Object.defineProperties(preview, { clientWidth: { value: 650 }, clientHeight: { value: 450 } })
    const doc = preview.contentDocument!
    doc.body.innerHTML = '<pre><code>long code</code></pre>'
    const fence = doc.querySelector('pre')!
    Object.defineProperties(fence, { clientWidth: { value: 300 }, scrollWidth: { value: 1000 } })
    Object.defineProperty(doc, 'scrollingElement', { value: doc.documentElement })
    doc.elementFromPoint = (x, y) => x === 80 && y === 40 ? fence.firstElementChild : doc.body
    const wheel = (deltaX: number, deltaY: number, shiftKey = false) => {
      preview.parentElement!.dispatchEvent(new dom.window.WheelEvent('wheel', { deltaX, deltaY, shiftKey, clientX: 50, clientY: 40, cancelable: true }))
    }
    wheel(120, 18)
    assert.equal(fence.scrollLeft, 120)
    assert.equal(doc.documentElement.scrollTop, 18)
    wheel(0, -40, true)
    assert.equal(fence.scrollLeft, 80)
    assert.equal(doc.documentElement.scrollTop, 18)
    const touch = (type: string, points: [number, number][]) => {
      const event = new dom.window.Event(type, { cancelable: true, bubbles: true })
      Object.defineProperty(event, 'touches', { value: points.map(([clientX, clientY]) => ({ clientX, clientY })) })
      preview.parentElement!.dispatchEvent(event)
      return event.defaultPrevented
    }
    touch('touchstart', [[50, 40]])
    assert.equal(touch('touchmove', [[20, 41]]), true)
    assert.equal(fence.scrollLeft, 140, 'finger travel is converted to iframe CSS pixels')
    assert.equal(doc.documentElement.scrollTop, 18)
    touch('touchstart', [[20, 41], [90, 55]])
    assert.equal(touch('touchmove', [[15, 41], [95, 55]]), false, 'two fingers retain the existing gesture')
    touch('touchend', [])
    touch('touchstart', [[50, 40]])
    touch('touchmove', [[50, 30]])
    assert.equal(doc.documentElement.scrollTop, 28, 'a vertical swipe scrolls the static reader')
    assert.equal(fence.scrollLeft, 140)
    touch('touchcancel', [])
    assert.equal(touch('touchmove', [[35, 15]]), false)
    doc.elementFromPoint = () => doc.body
    wheel(30, 10)
    assert.equal(doc.documentElement.scrollLeft, 30)
    assert.equal(doc.documentElement.scrollTop, 38)
    document.documentElement.dataset.theme = 'dark'
    await act(async () => root.render(createElement(SlideIframePreview, {
      key: 'failed-markdown', frame: { ...base, srcDoc: undefined, markdownSource: { path: 'notes.md' }, problem: 'Source unavailable' }, width: 650, height: 450,
    })))
    const status = document.querySelector('.annotation-viewer-slide-frame-status') as HTMLElement
    assert.equal(status.textContent, 'Source unavailable')
    assert.match(status.style.color, /var\(--color-text/)
    assert.match((status.parentElement as HTMLElement).style.background, /var\(--tlda-canvas-background/)
    assert.equal(document.querySelector('iframe'), null, 'a failed preview does not grant iframe access')
    await act(async () => root.render(createElement(SlideIframePreview, { key: 'other', frame: base, width: 650, height: 450 })))
    assert.equal(document.querySelector('iframe')!.getAttribute('sandbox'), '', 'other inline content remains opaque')
    await act(async () => root.render(createElement(SlideIframePreview, {
      key: 'slide', frame: { ...base, mode: 'slide', srcDoc: undefined, path: '/docs/example/deck.html' }, width: 650, height: 450,
    })))
    const frame = document.querySelector('iframe')!
    assert.equal(frame.hasAttribute('sandbox'), false)
    const event = new dom.window.WheelEvent('wheel', { deltaY: 100, cancelable: true, bubbles: true })
    frame.parentElement!.dispatchEvent(event)
    assert.equal(event.defaultPrevented, false, 'slide input is unchanged')
    assert.equal(frame.style.pointerEvents, 'none')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
  }
})
