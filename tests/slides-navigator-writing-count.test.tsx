/**
 * The counter in Writing counts Writing's own slide list.
 *
 * Writing lays out its slides from the list its own frame reports, which can
 * differ from the preview's. The counter took its total from the preview's
 * list, so in Writing it could read "1 / 3" over four slides, and Next stopped
 * one slide early.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// Depth-control chrome is unrelated to the counter. Keep its app-wide
// subscriptions and stylesheet out of this mounted navigator, as
// slides-navigator-fragment-source.test.tsx does.
registerHooks({ load(url, context, next) {
  if (url.endsWith('/src/DeckWorkflow.tsx')) return {
    format: 'module', shortCircuit: true,
    source: 'export const DeckWorkflowControls=({arrangementControl})=>arrangementControl ?? null',
  }
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
  return next(url, context)
} })

test('the Writing counter totals the slides Writing reports, not the preview list', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://tlda.test/' })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' },
    licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
    Event: dom.window.Event, Blob: dom.window.Blob, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true } })
  const originalSetInterval = globalThis.setInterval
  globalThis.setInterval = dom.window.setInterval.bind(dom.window) as any
  t.after(() => { globalThis.setInterval = originalSetInterval })
  const React = await import('react')
  ;(globalThis as any).React = React
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { SlidesNavigator } = await import('../src/SlidesNavigator.tsx')
  const primary = { id: 'shape:writing-count', type: 'html-page', x: 0, y: 0,
    props: { url: '/deck.html?_tldaDeck=1', w: 3000, h: 640 }, meta: {} }
  const writing = { ...primary, id: `${primary.id}-writing`, x: -3000,
    props: { ...primary.props, h: 4300, w: 960 },
    meta: { managedKind: 'deck-writing', canonicalDeckShapeId: primary.id } }
  const writingSlides = [0, 1, 2, 3].map(index => ({ index, indexh: index, indexv: 0, id: `slide-${index}` }))
  const doc = {
    name: 'writing-count', format: 'slides',
    pages: [{ shapeId: primary.id, bounds: { x: 0, y: 0 } }],
    deckLayout: { rects: [0, 1, 2].map(index => ({ x: index * 1000, y: 0, width: 960, height: 640, indexh: index, indexv: 0 })) },
    slideInfo: [{ width: 960, height: 640, slides: writingSlides }],
  }
  const frames = new Map<string, HTMLIFrameElement>()
  for (const record of [primary, writing]) {
    const holder = document.createElement('div'), frame = document.createElement('iframe')
    holder.dataset.shapeId = record.id; holder.append(frame); document.body.append(holder)
    frames.set(record.id, frame)
    Object.defineProperty(frame.contentWindow!, 'postMessage', { configurable: true, value: () => {} })
  }
  let camera = { x: 3000, y: 0, z: 1 }
  const listeners = new Set<() => void>()
  const editor = {
    getCurrentPageShapes: () => [primary, writing], getIsReadonly: () => false,
    getShape: (id: string) => id === primary.id ? primary : id === writing.id ? writing : undefined,
    getShapePageBounds: (id: string) => { const s = id === primary.id ? primary : writing; return { x: s.x, y: s.y, w: s.props.w, h: s.props.h } },
    getViewportScreenBounds: () => ({ width: 1200, height: 800 }),
    getViewportPageBounds: () => ({ minX: -camera.x, maxX: -camera.x + 1200 / camera.z, minY: -camera.y, maxY: -camera.y + 800 / camera.z }),
    getCamera: () => camera,
    pageToScreen: ({ x, y }: { x: number; y: number }) => ({ x: (x + camera.x) * camera.z, y: (y + camera.y) * camera.z }),
    setCamera: (target: typeof camera) => { camera = target; for (const listen of listeners) listen() },
    store: { get: () => null, listen: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const counter = () => document.querySelector('.slides-nav-counter')!.textContent!
  await act(async () => root.render(createElement(SlidesNavigator as any, { editor, document: doc })))
  await act(async () => {
    window.dispatchEvent(new dom.window.MessageEvent('message', {
      source: frames.get(writing.id)!.contentWindow,
      data: { type: 'tlda-deck-extent', shapeId: writing.id, width: 960, height: 640, slides: writingSlides },
    }))
  })
  assert.match(counter(), /1 \/ 4/, 'Writing counts its own four slides, not the preview layout\'s three')
  for (let step = 0; step < 3; step++) {
    await act(async () => {
      window.dispatchEvent(new dom.window.MessageEvent('message', { data: {
        type: 'tlda-fragment-state', shapeId: writing.id, indexh: step, indexv: 0, current: 0, total: 2,
      } }))
    })
    const next = document.querySelector('button[aria-label="Next slide"]') as HTMLButtonElement | null
    assert.ok(next, `Next slide is available before slide ${step + 2}`)
    await act(async () => next.click())
  }
  assert.match(counter(), /4 \/ 4/, 'Next reaches Writing\'s last slide')
})
