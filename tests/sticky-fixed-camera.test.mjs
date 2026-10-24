import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import ts from 'typescript'

// Real hook, editor, snapshot load and playback engine. Measured viewport
// rectangles are synthetic; this cannot accept nested browser CSS/layout.
test('fixed sticky camera preserves recorded geometry through zero-duration reload at a half-size viewport', async () => {
  const dom = new JSDOM('<div id="editor"></div><div id="react"></div>', { pretendToBeVisual: true, url: 'https://example.test' })
  for (const key of ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
  }
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true })
  Object.defineProperty(document, 'fonts', { value: { add() {}, delete() {}, check: () => true, ready: Promise.resolve() } })
  const td = await import('tldraw')
  const { PlaybackEngine } = await import('../src/recording/playbackEngine.ts')
  const prelude = await import('../src/recording/prelude.ts')
  const makeEditor = () => new td.Editor({ store: td.createTLStore({ shapeUtils: td.defaultShapeUtils }), shapeUtils: td.defaultShapeUtils,
    bindingUtils: td.defaultBindingUtils, tools: [...td.defaultTools, ...td.defaultShapeTools], getContainer: () => document.getElementById('editor') })
  const original = makeEditor()
  original.createShapes([{ id: 'shape:answer', type: 'geo', x: 100, y: 200, props: { w: 798.98, h: 300 } }])
  original.setCamera({ x: -100, y: -200, z: 0.5 })
  const snapshot = td.getSnapshot(original.store)
  const recording = { id: 'ink', duration_ms: 0, baseSnapshot: snapshot, events: [{ kind: 'base', t: 0, snapshot }] }
  const imports = {
    react: React, './playbackEngine': { PlaybackEngine }, './recorder': { noteParentJump() {} },
    './recordingApi': { getRecording: async () => recording, recordingAudioUrl: () => '' },
    '../shapes/fleet-utils': { FLEET_SHAPE_TYPES: new Set() },
    './docViewPlayback': { parseRecordingRef: () => ({ id: 'ink', privateDraft: true }), documentShapeUtils: () => td.defaultShapeUtils,
      frozenPlaybackStore: () => { const store = td.createTLStore({ shapeUtils: td.defaultShapeUtils }); td.loadSnapshot(store, snapshot); return store } },
    './nestedPlayback': { syncNestedAudio() {} }, './prelude': prelude,
    '../classroom/privateTransport': { privateCredentials: () => 'omit' },
    './exportPlayback': { ExportPlayback: React.createContext(null) },
  }
  const source = readFileSync(new URL('../src/recording/useDocViewPlayback.ts', import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', js)(name => { assert.ok(name in imports, name); return imports[name] }, mod, mod.exports)
  let playback
  function Harness() { playback = mod.exports.useDocViewPlayback('synthetic', 'draft:ink', { camera: { x: -100, y: -200, z: 1 }, restAtEnd: true }); return null }
  const root = createRoot(document.getElementById('react'))
  const player = makeEditor()
  try {
    await React.act(async () => { root.render(React.createElement(Harness)); await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.ok(playback.meta)
    player.updateViewportScreenBounds(new td.Box(0, 0, 826.98, 445.99))
    await React.act(() => playback.onEditorMount(player))
    assert.equal(player.getZoomLevel(), 1)
    assert.equal(player.getShape('shape:answer').props.w, 798.98)
    await React.act(() => playback.scrub(0))
    player.updateViewportScreenBounds(new td.Box(0, 0, 413.49, 222.995))
    assert.equal(player.getZoomLevel(), 1)
    assert.equal(player.getShape('shape:answer').props.w, 798.98)
    // Positive control: snapshot camera is actually different and detectable.
    player.loadSnapshot(snapshot)
    assert.equal(player.getZoomLevel(), 0.5)
  } finally {
    await React.act(() => root.unmount())
    player.dispose(); original.dispose(); dom.window.close()
  }
})
