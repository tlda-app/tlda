import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { STICKY_PLAYER_OVERRIDES } from '../src/sticky/playerEditors.ts'

// Real nested Tldraw components and body key listeners. DOM geometry/focus is
// synthetic: the operator still verifies native Browse/keyboard on the device.
test('minus zooms the outer canvas without zooming a hidden read-only sticky player', async () => {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: 'https://example.test' })
  for (const key of ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
  }
  globalThis.FontFace = class { constructor() { this.status = 'loaded' } async load() { return this } }
  window.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: (_target, key) => key === 'measureText' ? () => ({ width: 0 }) : () => {} })
  window.HTMLImageElement.prototype.decode = async () => {}
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true })
  Object.defineProperty(navigator, 'onLine', { value: false })
  Object.defineProperty(document, 'fonts', { value: Object.assign(new Set(), { check: () => true, ready: Promise.resolve() }) })
  // Do not fetch application assets or license/network resources from this DOM test.
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { headers: { 'content-type': 'application/json' } })
  window.fetch = globalThis.fetch
  const { Tldraw, Box } = await import('tldraw')
  const source = readFileSync(new URL('../src/shapes/AvStickyBody.tsx', import.meta.url), 'utf8')
  assert.match(source, /overrides=\{STICKY_PLAYER_OVERRIDES\}/)
  let outer, inner
  const options = { animationMediumMs: 0 }
  const mountOuter = editor => { outer = editor; editor.updateViewportScreenBounds(new Box(0, 0, 1200, 834)) }
  const mountInner = editor => { inner = editor; editor.updateInstanceState({ isReadonly: true }); editor.updateViewportScreenBounds(new Box(0, 0, 800, 446)) }
  const root = createRoot(document.getElementById('root'))
  const render = overrides => root.render(React.createElement(Tldraw, { hideUi: true, options, onMount: mountOuter },
    React.createElement('div', { style: { position: 'absolute', width: 800, height: 446 } },
      React.createElement(Tldraw, { hideUi: true, options, overrides, onMount: mountInner }))))
  const settle = () => new Promise(resolve => setTimeout(resolve, 80))
  async function pressMinus() {
    // Both editors being considered focused is the reported failure state.
    // Dispatch a real bubbling DOM key event: no action/helper invocation.
    await React.act(async () => {
      outer.updateInstanceState({ isFocused: true }); inner.updateInstanceState({ isFocused: true })
      outer.setCamera({ x: 104, y: -1388, z: 1 }, { immediate: true })
      inner.setCamera({ x: -105, y: -1828, z: 1 }, { immediate: true })
      await settle()
    })
    await React.act(async () => {
      outer.getContainer().dispatchEvent(new window.KeyboardEvent('keydown', { key: '-', code: 'Minus', bubbles: true, cancelable: true }))
      outer.getContainer().dispatchEvent(new window.KeyboardEvent('keyup', { key: '-', code: 'Minus', bubbles: true }))
      await settle()
    })
  }
  try {
    await React.act(async () => { render({}); await settle() })
    assert.ok(outer && inner)
    await pressMinus()
    assert.ok(outer.getZoomLevel() < 1, 'outer zoom is exercised')
    assert.ok(inner.getZoomLevel() < 1, 'old hidden readonly player also consumes minus')
    await React.act(async () => { render(STICKY_PLAYER_OVERRIDES); await settle() })
    await pressMinus()
    assert.ok(outer.getZoomLevel() < 1, 'outer zoom remains available')
    const { x, y, z } = inner.getCamera()
    assert.deepEqual({ x, y, z }, { x: -105, y: -1828, z: 1 })
  } finally {
    await React.act(() => root.unmount())
    globalThis.fetch = originalFetch
    dom.window.close()
  }
})
