/**
 * A deck's history column sits below the live deck (current height + 120),
 * also when history is opened from a URL.
 *
 * History opened from a URL commits a version on the first render, before the
 * editor exists. The old deck's y offset was set by an effect that read the
 * editor, so it did nothing then and nothing re-ran it: the old deck stayed at
 * y = 0, drawn over the live deck. The offset now follows the live deck, and
 * falls back to the page's own height until the editor is there. This renders
 * the hook the way SvgDocument does: commit a version with no editor, then make
 * the editor available and bump `editorMounted`, as SvgDocument does when
 * tldraw mounts.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Editor } from 'tldraw'
import type { SvgDocument } from '../src/svgDocumentLoader'

test('a deck history column is moved below the live deck once the editor mounts', async () => {
  const handlesBeforeMount = new Set(process._getActiveHandles())
  // Importing the hook starts fleet timers at module load (filter sweep, freeze
  // census) that keep the process alive. Note what starts during the test, and
  // stop it at the end so the run exits by itself.
  const started: NodeJS.Timeout[] = []
  const realSetTimeout = globalThis.setTimeout
  const realSetInterval = globalThis.setInterval
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => { const t = realSetTimeout(...args); started.push(t); return t }) as typeof setTimeout
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => { const t = realSetInterval(...args); started.push(t); return t }) as typeof setInterval
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://tlda.test/' })
  Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/' } })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
    Event: dom.window.Event, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true,
    value: { userAgent: 'Mozilla/5.0 Chrome/125 Safari/537.36', maxTouchPoints: 0, sendBeacon: () => true } })
  globalThis.fetch = (async () => new Response('{}', { status: 404 })) as typeof fetch
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { useShadowOverlay } = await import('../src/hooks/useShadowOverlay.ts')

  const deckShapeId = 'shape:live-deck'
  const document_ = {
    name: 'deck', format: 'slides',
    pages: [{ shapeId: deckShapeId, src: '/docs/deck/x.html?_tldaDeck=1', bounds: { x: 0, y: 0, width: 57405, height: 1690 }, source: { file: 'x.qmd' } }],
  }
  // An editor that knows the live deck and nothing else. Any other call is a
  // no-op, which is all the page column needs to stay inert here.
  const editor = new Proxy({
    getShape: (id: string) => (id === deckShapeId ? { id, props: { h: 1690, w: 57405 } } : undefined),
    getCurrentPageShapes: () => [],
    getViewportPageBounds: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
    getShapePageBounds: () => null,
    getShapeUtil: () => ({}),
    store: { listen: () => () => {}, query: { records: () => ({ get: () => [] }) } },
  }, { get: (target: Record<PropertyKey, unknown>, key) => (key in target ? target[key] : () => undefined) }) as unknown as Editor
  const editorRef = { current: null as Editor | null }
  let latest: ReturnType<typeof useShadowOverlay> | null = null
  function Harness({ mounted }: { mounted: number }) {
    latest = useShadowOverlay(editorRef, document_ as unknown as SvgDocument, 'deck', { current: new Set() }, { current: [] }, { current: null }, 0, mounted)
    return null
  }
  const container = document.getElementById('root')!
  const root = createRoot(container)
  await act(async () => { root.render(createElement(Harness, { mounted: 0 })) })
  await act(async () => { latest!.handleShadowScrubVersion({ hash: '39a2b9e29801cd4cdfb10c51983a76a91a7e9da6', timestamp: 1 }) })
  assert.equal(latest!.shadowYOffset, 1690 + 120, 'before the editor exists the old deck is already below the live deck, by the page height')
  editorRef.current = editor
  await act(async () => { root.render(createElement(Harness, { mounted: 1 })) })
  assert.equal(latest!.shadowYOffset, 1690 + 120, 'the old deck sits below the live deck, 120 under its bottom edge')
  await act(async () => { root.unmount() })
  dom.window.close()
  globalThis.setTimeout = realSetTimeout
  globalThis.setInterval = realSetInterval
  for (const t of started) clearTimeout(t)
  await new Promise(resolve => realSetTimeout(resolve, 50))
  for (const handle of process._getActiveHandles()) {
    if (!handlesBeforeMount.has(handle) && handle.constructor.name === 'MessagePort') {
      ;(handle as { close(): void }).close()
    }
  }
})
