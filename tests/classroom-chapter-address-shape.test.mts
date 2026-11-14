import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

registerHooks({
  load(url, context, next) {
    if (url.endsWith('/bundledKatexCss.ts')) return { format: 'module', shortCircuit: true, source: 'export const bundledKatex = { css: "", fonts: {} }' }
    if (/\.css(?:\?raw)?$/.test(url)) return { format: 'module', shortCircuit: true, source: 'export default ""' }
    return next(url, context)
  },
})

// One reader canvas holding two page shapes: the solution chapter (the page the
// route names) and a student's handed-in page drawn beside it. Only the routed
// page's reading position is the address, so only it may write location.hash.
test('only the address page shape writes the chapter hash; a page beside it never does', async t => {
  const getActiveHandles = () => (process as unknown as { _getActiveHandles: () => object[] })._getActiveHandles()
  const handlesBefore = new Set(getActiveHandles())
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'https://reader.example.test/course/app.html?course=qtm285&location=homework/hw-solutions.html',
    pretendToBeVisual: true,
  })
  const previousSetInterval = globalThis.setInterval
  globalThis.setInterval = dom.window.setInterval.bind(dom.window) as typeof globalThis.setInterval
  Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'publication', pages: 'files', basePath: '/course/',
    database: { http: 'https://api.example.test', ws: 'wss://api.example.test' },
    store: { http: 'https://api.example.test', ws: 'wss://api.example.test' }, licenseKey: '' } })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, location: dom.window.location,
    history: dom.window.history, sessionStorage: dom.window.sessionStorage, localStorage: dom.window.localStorage,
    Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MessageEvent: dom.window.MessageEvent,
    MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  // JSDOM lays nothing out; the frames are 800 CSS px wide, drawn 800 wide.
  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 })

  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { EditorContext, createShapeId } = await import('tldraw')
  const { ClassroomNavigation } = await import('../src/classroom/ClassroomNavigation')
  const { ClassroomPageShapeUtil } = await import('../src/classroom/ClassroomPageShape')

  const mainId = createShapeId('classroom-homework%2Fhw-solutions.html')
  const besideId = createShapeId('classroom-beside-homework%2Fhw-solutions.html')
  const shape = (id: string, x: number, url: string) => ({ id, type: 'html-page' as const, typeName: 'shape' as const, x, y: 16,
    rotation: 0, index: 'a1', parentId: 'page:page', isLocked: true, opacity: 1, meta: {}, props: { w: 800, h: 9000, url } })
  const records: Record<string, ReturnType<typeof shape>> = {
    [mainId]: shape(mainId, 16, 'https://reader.example.test/course/homework/hw-solutions.html'),
    [besideId]: shape(besideId, -864, 'https://store.example.test/docs/submission-abc/hw.html'),
  }
  // The reader is scrolled to canvas y 3000: past each page's second section.
  const editor = {
    getCurrentToolId: () => 'select', user: { getIsDarkMode: () => false },
    getShape: (id: string) => records[id], store: { put: () => {} },
    getViewportScreenBounds: () => ({ x: 0, y: 0, w: 1180, h: 820 }),
    getViewportPageBounds: () => ({ x: 0, y: 3000, w: 1180, h: 820 }),
    setCamera: () => {}, centerOnPoint: () => {},
  }
  const util = new ClassroomPageShapeUtil(editor as unknown as import('tldraw').Editor)
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await act(async () => root.unmount())
    dom.window.close()
    globalThis.setInterval = previousSetInterval
    for (const handle of getActiveHandles())
      if (!handlesBefore.has(handle) && handle.constructor?.name === 'MessagePort' && 'close' in handle) (handle as { close: () => void }).close()
  })
  const render = async () => act(async () => {
    root.render(createElement(EditorContext.Provider, { value: editor as unknown as import('tldraw').Editor },
      createElement(ClassroomNavigation.Provider, { value: { addressShape: mainId, open: () => {} } },
        createElement('div', { 'data-shape-id': mainId }, util.component(records[mainId] as never)),
        createElement('div', { 'data-shape-id': besideId }, util.component(records[besideId] as never)))))
  })
  await render(); await render()
  const frameOf = (id: string) => document.querySelector<HTMLIFrameElement>(`[data-shape-id="${id}"] iframe`)!
  for (const id of [mainId, besideId]) await act(async () => { frameOf(id).dispatchEvent(new dom.window.Event('load')) })
  const headings = async (id: string, origin: string, sections: Record<string, number>) => act(async () => {
    dom.window.dispatchEvent(new dom.window.MessageEvent('message', { origin, source: frameOf(id).contentWindow, data: {
      type: 'tlda-headings', shapeId: id, positions: sections, outline: Object.keys(sections).map(section => ({ id: section })) } }))
  })

  // The handed-in page reports its own sections first: the address is untouched.
  await headings(besideId, 'https://store.example.test', { 'my-answer-1': 100, 'my-answer-2': 2000 })
  assert.equal(location.hash, '', 'a page beside the address page does not write the hash')

  // The routed page reports its sections: the address follows its reading position.
  await headings(mainId, 'https://reader.example.test', { 'exercise-1': 100, 'exercise-2': 2000, 'exercise-3': 6000 })
  assert.equal(location.hash, '#exercise-2')

  // The beside page reporting again does not take the address over.
  await headings(besideId, 'https://store.example.test', { 'my-answer-1': 100, 'my-answer-2': 2000 })
  assert.equal(location.hash, '#exercise-2')
})
