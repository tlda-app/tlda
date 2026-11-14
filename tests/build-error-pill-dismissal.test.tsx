import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

// DOM interaction check only; computed layout and scrolling need the real app.
registerHooks({ load(url, context, next) {
  return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : next(url, context)
} })

test('build-error popup dismisses outside and on Escape, preserves inside interaction, and reopens', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(dom.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/',
  } })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, location: dom.window.location,
    Event: dom.window.Event, Blob: dom.window.Blob, MutationObserver: dom.window.MutationObserver,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (fn: FrameRequestCallback) => setTimeout(() => fn(Date.now()), 0),
    cancelAnimationFrame: clearTimeout, IS_REACT_ACT_ENVIRONMENT: true,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement } = React
  const { createRoot } = await import('react-dom/client')
  const { EditorContext } = await import('tldraw')
  const { BuildErrorPill } = await import('../src/pills/BuildErrorPill')
  let errors = [{ message: 'Build failed\nActual error detail' }]
  let notify = () => {}
  const editor = { store: {
    get: () => ({ props: { errorsJson: JSON.stringify(errors) } }),
    listen: (listener: () => void) => { notify = listener; return () => {} },
  } }
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => { await act(async () => root.unmount()); dom.window.close() })
  await act(async () => root.render(createElement(EditorContext.Provider, { value: editor as unknown as import('tldraw').Editor }, createElement(BuildErrorPill))))
  const popup = () => document.querySelector('.build-error-list')
  const open = async () => act(async () => (document.querySelector('.build-error-badge') as HTMLElement).click())
  await open()
  assert.ok(popup())
  const backdrop = document.querySelector('.build-error-backdrop')
  assert.ok(backdrop, 'outside hits need a parent-document target above embedded documents')
  let canvasActions = 0
  const count = () => { canvasActions++ }
  for (const type of ['pointerdown', 'pointerup', 'click']) document.body.addEventListener(type, count)
  await act(async () => {
    for (const type of ['pointerdown', 'pointerup', 'click']) backdrop.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true }))
  })
  assert.equal(popup(), null)
  assert.equal(canvasActions, 0, 'dismissal must consume the complete pointer sequence')
  await open()
  const detail = document.querySelector('.build-error-rest')!
  const selection = window.getSelection()!
  const range = document.createRange(); range.selectNodeContents(detail)
  selection.removeAllRanges(); selection.addRange(range)
  const wheel = new dom.window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 50 })
  await act(async () => {
    detail.dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true }))
    detail.dispatchEvent(wheel)
  })
  assert.ok(popup(), 'inside pointer and wheel events do not dismiss')
  assert.equal(selection.toString(), 'Actual error detail')
  assert.equal(wheel.defaultPrevented, false, 'native popup scrolling stays available')
  await act(async () => document.activeElement!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  assert.equal(popup(), null)
  await open()
  assert.ok(popup(), 'the error remains available after dismissal')
  await act(async () => { errors = []; notify() })
  assert.equal(popup(), null)
  const hiddenEscape = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  document.body.dispatchEvent(hiddenEscape)
  assert.equal(hiddenEscape.defaultPrevented, false, 'a cleared build error must not consume Escape')
  await act(async () => { errors = [{ message: 'New build error' }]; notify() })
  assert.equal(document.activeElement, popup(), 'returning visible errors restore popup focus')
})
