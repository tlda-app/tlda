import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'

// Cmd-click on a SyncTeX page opens its source in the editor the
// `source-click-target` preference names; Cmd-Shift-click opens the other one,
// as it does on a rendered HTML passage (tests/html-source-click.test.mts).
// This drives the real BrowseTool on a real tldraw editor and checks that the
// pointer's Shift state reaches the page's source-click callback.

const dom = new JSDOM('<!doctype html><body><div id="editor"></div></body>', { pretendToBeVisual: true, url: 'https://example.test' })
for (const key of ['window', 'document', 'CustomEvent', 'localStorage', 'sessionStorage', 'location', 'navigator', 'Element', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'DOMParser', 'XMLSerializer', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
}
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
Object.defineProperty(document, 'fonts', { value: { add() {}, delete() {}, check: () => true, ready: Promise.resolve() } })
dom.window.Element.prototype.hasPointerCapture = () => false
Object.defineProperty(navigator, 'onLine', { value: false })
const originalFetch = globalThis.fetch
globalThis.fetch = async () => new Response(null, { status: 204 })
const originalBroadcastChannel = globalThis.BroadcastChannel
Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true, writable: true })
Object.assign(window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, pages: 'store', basePath: '/', licenseKey: '' } })
const originalSetInterval = globalThis.setInterval
const intervals = new Set<ReturnType<typeof setInterval>>()
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const timer = originalSetInterval(...args)
  timer.unref()
  intervals.add(timer)
  return timer
}) as typeof setInterval

const { Editor, createTLStore, defaultShapeUtils, defaultBindingUtils, defaultTools, defaultShapeTools, Vec, createShapeId } = await import('tldraw')
const { BrowseTool } = await import('../src/tools/BrowseTool/BrowseTool')
const { SvgPageShapeUtil } = await import('../src/shapes/SvgPageShape')
const { setOnSourceClick } = await import('../src/stores')

after(() => {
  setOnSourceClick(null)
  dom.window.close()
  for (const timer of intervals) clearInterval(timer)
  globalThis.setInterval = originalSetInterval
  globalThis.BroadcastChannel = originalBroadcastChannel
  globalThis.fetch = originalFetch
})

test('Cmd-click on a SyncTeX page passes alternate=false; Cmd-Shift-click passes alternate=true', () => {
  const shapeUtils = [...defaultShapeUtils, SvgPageShapeUtil]
  const container = document.getElementById('editor')!
  const editor = new Editor({
    store: createTLStore({ shapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils, bindingUtils: defaultBindingUtils,
    tools: [...defaultTools.filter(tool => tool.id !== 'select'), ...defaultShapeTools, BrowseTool],
    getContainer: () => container, initialState: 'select',
  })
  try {
    const id = createShapeId('page-1')
    editor.createShape({ id, type: 'svg-page', x: 0, y: 0, props: { w: 600, h: 800 } } as never)
    editor.setCamera({ x: 0, y: 0, z: 1 })

    const calls: Array<{ shapeId: string; y: number; alternate: boolean }> = []
    setOnSourceClick((shapeId, y, alternate) => { calls.push({ shapeId, y, alternate }) })

    const click = (shiftKey: boolean) => {
      const base = { type: 'pointer', target: 'canvas', point: new Vec(300, 400, 0.5), pointerId: 1, button: 0, isPen: false, shiftKey, altKey: false, ctrlKey: false, metaKey: true, accelKey: true } as const
      editor.dispatch({ ...base, name: 'pointer_down' } as never)
      editor.dispatch({ ...base, name: 'pointer_up' } as never)
      editor.dispatch({ type: 'misc', name: 'tick', elapsed: 16 } as never)
    }

    click(false)
    click(true)

    assert.equal(calls.length, 2, `two Cmd-clicks on the page reach the source-click callback: ${JSON.stringify(calls)}`)
    assert.equal(calls[0].shapeId, id)
    assert.ok(Math.abs(calls[0].y - 0.5) < 0.01, `click at page middle: ${calls[0].y}`)
    assert.equal(calls[0].alternate, false, 'Cmd-click opens the preferred editor')
    assert.equal(calls[1].alternate, true, 'Cmd-Shift-click opens the other editor')
  } finally {
    editor.dispose()
  }
})
