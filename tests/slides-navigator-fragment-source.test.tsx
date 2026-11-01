/**
 * Only the frame on the canvas speaks for the deck's fragment step. A report from
 * another frame of the same shape (a staging replacement that is not committed
 * yet) must not overwrite the step the navigator remembers for it.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// Depth-control chrome is unrelated to the navigator's iframe protocol. Keep
// its app-wide subscriptions out of this mounted navigator regression.
registerHooks({ load(url, context, next) {
  if (url.endsWith('/src/DeckWorkflow.tsx')) return {
    format: 'module', shortCircuit: true,
    source: 'export const DeckWorkflowControls=({arrangementControl})=>arrangementControl ?? null',
  }
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
  return next(url, context)
} })

function deckDocument() {
  return {
    name: 'qtm285-book',
    format: 'slides',
    pages: [{ shapeId: 'shape:deck', bounds: { x: 0, y: 0 } }],
    deckLayout: {
      rects: [
        { x: 0, y: 0, width: 960, height: 640, indexh: 0, indexv: 0 },
        { x: 1000, y: 0, width: 960, height: 640, indexh: 1, indexv: 0 },
        { x: 2000, y: 0, width: 960, height: 640, indexh: 2, indexv: 0 },
      ],
    },
  }
}


test('a staging frame\'s fragment report cannot overwrite the deck\'s remembered fragment step', async (t) => {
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
  const primary = { id: 'shape:writing-controls', type: 'html-page', x: 0, y: 0,
    props: { url: '/deck.html?_tldaDeck=1', w: 3000, h: 640 }, meta: {} }
  const writing = { ...primary, id: `${primary.id}-writing`, x: -3000,
    props: { ...primary.props, h: 3200, w: 960 },
    meta: { managedKind: 'deck-writing', canonicalDeckShapeId: primary.id } }
  const doc = { ...deckDocument(), name: 'writing-controls',
    pages: [{ shapeId: primary.id, bounds: { x: 0, y: 0 } }],
    slideInfo: [{ width: 960, height: 640, slides: [0, 1, 2].map(index => ({ index, indexh: index, indexv: 0, id: `slide-${index}` })) }] }
  const messages: Array<{ target: string; type: string; indexh?: number }> = []
  const frames = new Map<string, HTMLIFrameElement>()
  for (const record of [primary, writing]) {
    const holder = document.createElement('div'), frame = document.createElement('iframe')
    holder.dataset.shapeId = record.id; holder.append(frame); document.body.append(holder)
    frames.set(record.id, frame)
    Object.defineProperty(frame.contentWindow!, 'postMessage', { configurable: true,
      value: (message: { type: string; indexh?: number }) => messages.push({ target: record.id, ...message }) })
  }
  let camera = { x: 3000, y: 0, z: 1 }
  const cameraCalls: typeof camera[] = []
  const listeners = new Set<() => void>()
  const editor = {
    getCurrentPageShapes: () => [primary, writing], getIsReadonly: () => false,
    getShape: (id: string) => id === primary.id ? primary : id === writing.id ? writing : undefined,
    getShapePageBounds: (id: string) => { const s = id === primary.id ? primary : writing; return { x: s.x, y: s.y, w: s.props.w, h: s.props.h } },
    getViewportScreenBounds: () => ({ width: 1200, height: 800 }),
    getViewportPageBounds: () => ({ minX: -camera.x, maxX: -camera.x + 1200 / camera.z, minY: -camera.y, maxY: -camera.y + 800 / camera.z }),
    getCamera: () => camera,
    pageToScreen: ({ x, y }: { x: number; y: number }) => ({ x: (x + camera.x) * camera.z, y: (y + camera.y) * camera.z }),
    setCamera: (target: typeof camera) => { camera = target; cameraCalls.push(target); for (const listen of listeners) listen() },
    store: { get: () => null, listen: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn) } },
  }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  const button = (label: string) => document.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null
  const click = async (label: string) => { const control = button(label); assert.ok(control, `${label} stays visible`); await act(async () => control.click()) }
  const report = async (current: number, indexh = 0) => act(async () => {
    window.dispatchEvent(new dom.window.MessageEvent('message', { data: {
      type: 'tlda-fragment-state', shapeId: writing.id, indexh, indexv: 0, current, total: 2,
    } }))
  })
  await act(async () => root.render(createElement(SlidesNavigator as any, { editor, document: doc })))
  const writingExtent = async (source = frames.get(writing.id)!.contentWindow) => act(async () => {
    window.dispatchEvent(new dom.window.MessageEvent('message', {
      source,
      data: { type: 'tlda-deck-extent', shapeId: writing.id, width: 960, height: 640,
        slides: doc.slideInfo[0].slides },
    }))
  })
  messages.length = 0
  await writingExtent(frames.get(primary.id)!.contentWindow)
  assert.deepEqual(messages, [], 'another frame cannot announce Writing readiness')
  await writingExtent()
  messages.length = 0
  // The frame on the canvas reports step 1 on slide 0 (no source: the harness's usual report).
  await report(1)
  // A second frame for the same shape (a hidden staging replacement) reports step 0.
  await act(async () => {
    window.dispatchEvent(new dom.window.MessageEvent('message', {
      source: frames.get(primary.id)!.contentWindow,
      data: { type: 'tlda-fragment-state', shapeId: writing.id, indexh: 0, indexv: 0, current: 0, total: 2 },
    }))
  })
  // Re-assert the address as a reopened Writing frame would: the remembered step is what it sends.
  await writingExtent()
  const goto = messages.find(m => m.type === 'tlda-fragment-goto') as { current?: number } | undefined
  assert.equal(goto?.current, 1, 'the foreign frame\'s report did not replace the remembered fragment step')

  const storageKey = `tlda-deck-slide:${doc.name}:fragment:${writing.id}#0,0`
  assert.equal(window.sessionStorage.getItem(storageKey), '1', 'the actual frame saves its paused step')
  await act(async () => root.render(null))
  await act(async () => root.render(createElement(SlidesNavigator as any, { editor, document: doc })))
  messages.length = 0
  await report(0)
  assert.ok(messages.some(m => m.type === 'tlda-fragment-goto' && (m as { current?: number }).current === 1), 'a fresh frame resumes the saved step')
  assert.equal(window.sessionStorage.getItem(storageKey), '1', 'the transient initial zero cannot erase the paused step')
  messages.length = 0
  await report(0)
  assert.ok(messages.some(m => m.type === 'tlda-fragment-goto' && (m as { current?: number }).current === 1), 'repeated readiness targets the same absolute step')
  assert.ok(!messages.some(m => m.type === 'tlda-fragment-next'), 'repeated readiness cannot over-advance with relative Next')
  await report(1)
  await report(0)
  assert.equal(window.sessionStorage.getItem(storageKey), '0', 'an intentional previous-fragment step saves zero')

  await act(async () => root.render(null))
  await act(async () => root.render(createElement(SlidesNavigator as any, { editor, document: doc })))
  messages.length = 0
  await report(0)
  assert.ok(!messages.some(m => m.type === 'tlda-fragment-next' ||
    (m.type === 'tlda-fragment-goto' && Number((m as { current?: number }).current) > 0)), 'a saved zero is not replayed as a stale positive step')

  await report(1)
  await act(async () => root.render(null))
  window.history.replaceState(null, '', '?slide=1')
  await act(async () => root.render(createElement(SlidesNavigator as any, { editor, document: doc })))
  messages.length = 0
  await report(0)
  assert.ok(!messages.some(m => m.type === 'tlda-fragment-next' || m.type === 'tlda-fragment-goto'), 'an explicit slide link keeps precedence over fragment resume')
})
