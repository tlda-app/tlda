// A TeX build error with no ref docview open: the click centers the canvas on
// the error's place (chat#9648324: a click on a location must arrive there).
import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

register('data:text/javascript,' + encodeURIComponent(
  "export async function load(url, context, next) {" +
  "  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };" +
  "  return next(url, context);" +
  "}",
))
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
dom.window.__TLDA_CONFIG__ = {
  name: 'test', database: { http: 'http://localhost', ws: 'ws://localhost' },
  store: { http: 'http://localhost', ws: 'ws://localhost' }, licenseKey: '', pages: 'store',
}
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.localStorage = dom.window.localStorage
globalThis.fetch = async () => ({
  ok: true, status: 200,
  json: async () => ({ meta: { texFile: 'main.tex', generated: '', totalLines: 50 }, lines: { '20': { page: 2, x: 100, y: 300, content: 'x' } } }),
  text: async () => '',
  headers: { get: () => 'application/json' },
})
const realSetInterval = globalThis.setInterval
globalThis.setInterval = () => ({})
const RealBroadcastChannel = globalThis.BroadcastChannel
globalThis.BroadcastChannel = undefined
const { showBuildErrorInReferenceDocviews } = await import('../src/docviewReference.ts')
globalThis.setInterval = realSetInterval
globalThis.BroadcastChannel = RealBroadcastChannel

function editorWith(shapes) {
  const centered = []
  const updated = []
  return {
    centered, updated,
    getCurrentPageShapes: () => shapes,
    getShapePageBounds: () => ({ x: 0, y: 2000, w: 612, h: 792 }),
    updateShape: (s) => updated.push(s),
    centerOnPoint: (p) => centered.push(p),
  }
}

test('with no ref docview open, the canvas centers on the error', async () => {
  const editor = editorWith([{ id: 'shape:p2', type: 'svg-page', props: { pageIndex: 1 } }])
  const shown = await showBuildErrorInReferenceDocviews(editor, 'paper', { file: 'main.tex', line: 20, message: 'bad' })
  assert.equal(shown, true)
  assert.equal(editor.centered.length, 1)
  assert.ok(editor.centered[0].y > 2000 && editor.centered[0].y < 2792, JSON.stringify(editor.centered[0]))
})

test('with a ref docview open, it is retargeted and the canvas is left where it is', async () => {
  const editor = editorWith([
    { id: 'shape:p2', type: 'svg-page', props: { pageIndex: 1 } },
    { id: 'shape:ref', type: 'fleet-docview', props: { sources: '["ref"]' } },
  ])
  const shown = await showBuildErrorInReferenceDocviews(editor, 'paper2', { file: 'main.tex', line: 20, message: 'bad' })
  assert.equal(shown, true)
  assert.equal(editor.centered.length, 0)
  assert.ok(editor.updated.some(s => s.id === 'shape:ref'))
})
