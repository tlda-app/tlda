// A clip panel's frame is read by every coordinate conversion in its viewport.
// A full-viewport panel (the HUD) sits at the origin, so its rect is never read:
// reading it forced a layout on pointer moves for a number nobody used.
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

registerHooks({ load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
  return next(url, context)
} })
const dom = new JSDOM('<!doctype html><body><div id="panel"></div></body>', { pretendToBeVisual: true, url: 'https://example.test/' })
Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/' } })
Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location,
  localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window), MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(fn, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) })
const { clipPanelFrame } = await import('../src/CanvasClipPanel')

test('a full-viewport clip panel answers its frame without reading layout; an inset one reads its rect', () => {
  const panel = document.getElementById('panel')!
  let reads = 0
  panel.getBoundingClientRect = () => { reads++; return new dom.window.DOMRect(120, 48, 300, 200) }
  assert.deepEqual(clipPanelFrame(panel, true), { x: 0, y: 0, scale: 1 })
  assert.equal(reads, 0, 'the HUD frame is the origin; no layout read')
  assert.deepEqual(clipPanelFrame(panel, false), { x: 120, y: 48, scale: 1 })
  assert.equal(reads, 1)
  assert.deepEqual(clipPanelFrame(null, false), { x: 0, y: 0, scale: 1 })
})
