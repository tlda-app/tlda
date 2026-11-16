import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
  return next(url, context)
} })

test('deck reload waits for strip geometry, preserves ink offsets, and follows real source movement once', async t => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://example.test/', pretendToBeVisual: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    location: dom.window.location, localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true } })
  const originalSetInterval = globalThis.setInterval
  globalThis.setInterval = dom.window.setInterval.bind(dom.window) as unknown as typeof setInterval
  // This DOM test does not use voice; Node's native channel would retain a
  // MessagePort when editorSetup imports the voice module.
  const originalBroadcastChannel = globalThis.BroadcastChannel
  Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true, writable: true })
  t.after(() => {
    globalThis.BroadcastChannel = originalBroadcastChannel
    globalThis.setInterval = originalSetInterval
    dom.window.close()
  })
  const { htmlIframeElements, noteHtmlIframeLoaded, whenHtmlIframeLoaded, disposeHtmlIframeLoadWaiters } = await import('../src/htmlIframeRegistry')
  const { htmlSourceLineCanvasPosition } = await import('../src/htmlSourceAnchors')
  const { captureDeckClusterAnchorPositions, annotationSourceAnchorAtCanvasPoint } = await import('../src/annotationSourceAnchor')
  const { remapAnnotations } = await import('../src/editorSetup')
  const page = { id: 'shape:deck-reload', type: 'html-page', meta: {}, props: { source: 'slides.qmd', url: '/slides.html?_tldaDeck=1', w: 5000, h: 1000 } }
  const bounds = { x: 0, y: 0, w: 5000, h: 1000 }
  const render = new JSDOM('<div class="scroll-page"><section data-index-h="0"><h2 data-source-line="10">First</h2></section></div><div class="scroll-page"><section data-index-h="1"><h2 data-source-line="100">Second</h2><p class="fragment visible current-fragment" data-source-line="110">Revealed</p></section></div><div class="scroll-page"><section data-index-h="2"><h2 data-source-line="900">Last</h2></section></div>')
  t.after(() => render.window.close())
  let sourceTop = 36010
  for (const [i, slide] of [...render.window.document.querySelectorAll<HTMLElement>('.scroll-page')].entries()) {
    const left = [0, 1500, 3500][i]
    Object.defineProperty(slide, 'getBoundingClientRect', { value: () => ({ left, right: left + 1000, width: 1000, top: 0, bottom: 1000 }) })
    for (const marker of slide.querySelectorAll<HTMLElement>('[data-source-line]')) {
      Object.defineProperty(marker, 'getClientRects', { value: () => [{}] })
      Object.defineProperty(marker, 'getBoundingClientRect', { value: () => ({ left: left + 40, top: marker.dataset.sourceLine === '100' ? sourceTop : marker.tagName === 'P' ? 400 : i === 2 ? 10 : 0 }) })
    }
  }
  ;(globalThis as unknown as { window: { __tldraw_editor__?: unknown } }).window.__tldraw_editor__ = { screenToPage: (point: { x: number; y: number }) => point }
  const frame = { contentDocument: render.window.document, clientWidth: 5000, clientHeight: 1000, getBoundingClientRect: () => ({ left: bounds.x, top: bounds.y, right: bounds.x + bounds.w, bottom: bounds.y + bounds.h, width: bounds.w, height: bounds.h }),
    contentWindow: { location: { href: page.props.url }, scrollX: 0, scrollY: 0 } } as unknown as HTMLIFrameElement
  htmlIframeElements.set(page.id, frame)
  t.after(() => { htmlIframeElements.delete(page.id); disposeHtmlIframeLoadWaiters(page.id) })

  // This is the failing-before distinction: native Reveal has a real marker,
  // but its vertical coordinate is not the canvas strip's coordinate.
  assert.equal(htmlSourceLineCanvasPosition(page, bounds, 100), null, 'native pre-strip geometry cannot remap ink')
  const setLayout = (ready: boolean) => render.window.document.querySelectorAll<HTMLElement>('.scroll-page').forEach(s => ready ? s.style.setProperty('--tlda-section-top', '0px') : s.style.removeProperty('--tlda-section-top'))
  sourceTop = 0; setLayout(true)
  const anchor = { anchored: true, shapeId: page.id, file: 'slides.qmd', line: 100, page: 0 }
  const ink = { id: 'shape:ink', type: 'draw', x: 1600, y: 37, meta: { sourceAnchor: anchor, clusterId: 'ink-cluster', anchorCanvasX: 1600, anchorCanvasY: 37 }, props: { segments: ['original stroke'] } }
  const companion = { ...ink, id: 'shape:companion', x: 1700, y: 82 }
  const panel = { id: 'shape:panel', type: 'fleet-chat', x: 100, y: 200, meta: {}, props: {} }
  const shapes = new Map<string, any>([page, ink, companion, panel].map(s => [s.id, s]))
  const editor = { getCurrentPageShapes: () => [...shapes.values()], getShape: (id: string) => shapes.get(id),
    getShapePageBounds: () => bounds,
    run: (fn: () => void) => fn(),
    updateShapes: (updates: any[]) => updates.forEach(u => shapes.set(u.id, { ...shapes.get(u.id), ...u })),
  } as unknown as Parameters<typeof remapAnnotations>[0]
  const doc = { name: 'deck', format: 'slides', pages: [] } as unknown as Parameters<typeof remapAnnotations>[1]
  const skipped = await captureDeckClusterAnchorPositions(editor, doc)
  assert.equal(skipped.size, 0)
  assert.equal(shapes.get(ink.id).meta.anchorCanvasY, 0, 'baseline is the old rendered line, not the stroke origin')
  assert.equal(shapes.get(ink.id).y, 37, 'capturing the old baseline does not move ink')

  frame.contentWindow!.location.href = '/slides.html?_tldaDeck=1&_tldaReload=new'
  const watch = whenHtmlIframeLoaded(page.id, frame.contentWindow!.location.href)
  let loaded = false; void watch.loaded.then(() => { loaded = true })
  sourceTop = 36010; setLayout(false)
  const dispose = noteHtmlIframeLoaded(page.id, frame)
  t.after(dispose)
  await Promise.resolve()
  assert.equal(loaded, false, 'load alone does not complete an unlaid-out deck')
  await remapAnnotations(editor, doc, skipped)
  assert.equal(shapes.get(ink.id).y, 37, 'a pre-layout remap preserves the existing stroke')
  sourceTop = 0; setLayout(true)
  assert.equal(await watch.loaded, true, 'actual style application completes the existing reload wait')
  watch.dispose()
  await remapAnnotations(editor, doc, skipped)
  await remapAnnotations(editor, doc, skipped)
  assert.equal(shapes.get(ink.id).y, 37)
  assert.equal(shapes.get(companion.id).y, 82)
  assert.deepEqual(shapes.get(ink.id).props, ink.props)

  const moving = await captureDeckClusterAnchorPositions(editor, doc)
  sourceTop = 120
  await remapAnnotations(editor, doc, moving)
  await remapAnnotations(editor, doc, moving)
  assert.equal(shapes.get(ink.id).y, 157, 'a genuine source-line movement moves ink by that delta once')
  assert.equal(shapes.get(companion.id).y, 202, 'cluster members retain their relative offset')
  assert.deepEqual(shapes.get(panel.id), panel, 'unrelated panel geometry is untouched')

  sourceTop = 0
  const physical = await annotationSourceAnchorAtCanvasPoint(editor, doc, 1600, 37)
  assert.equal(physical?.anchored && physical.line, 100, 'new ink uses its horizontal slide and physical passage, not another slide or the reading fragment')
  setLayout(false)
  const unknown = await captureDeckClusterAnchorPositions(editor, doc)
  setLayout(true); sourceTop = 240
  await remapAnnotations(editor, doc, unknown)
  assert.equal(shapes.get(ink.id).y, 157, 'an unknown old baseline preserves ink rather than guessing a movement')
})
