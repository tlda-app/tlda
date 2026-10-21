import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import React from 'react'
import { EventEmitter } from 'node:events'
import { computed } from '@tldraw/state'
import type { Editor } from 'tldraw'
import { deckPresentation, isDeckPresentationActive, keepDeckPresentation, releaseDeckPresentation } from '../src/deckNavHandshake'
import { arrivalCameraX, arrivalReadingOffset, cameraYForReadingOffset, readingOffsetOf } from '../src/readingPosition'

// Exercise the shipped render branch with lightweight children. The native app
// check separately uses the real deck; these children let us detect remounts.
const source = readFileSync(new URL('../src/shapes/HtmlPageShape.tsx', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('HtmlPageShape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const component = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'SpatialLodHtmlPage')
assert.ok(component, 'shipped SpatialLodHtmlPage found')
const compiled = ts.transpileModule(component.getText(parsed), {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText

test('presentation keeps its iframe across map zoom; leaving presentation restores map LOD', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="root"></div>')
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  let zoom = 0.8, active = true, viewportId: string | null = null, mounts = 0
  const editor = { getZoomLevel: () => zoom }
  function HtmlPageComponent() {
    React.useEffect(() => { mounts++ }, [])
    return <iframe title="deck" />
  }
  function MapPagePlaceholder() { return <div data-map-placeholder /> }
  function HTMLContainer({ children }: React.PropsWithChildren) { return <div>{children}</div> }
  function DeckMidLevel() { return <div data-mid-level /> }
  const Render = vm.runInNewContext(`${compiled}; SpatialLodHtmlPage`, {
    React, HtmlPageComponent, MapPagePlaceholder, HTMLContainer, DeckMidLevel,
    ExportPlayback: {}, useContext: () => false, useEditor: () => editor,
    useVisibilityViewportId: () => viewportId, useValue: (_name: string, read: () => unknown) => read(),
    getOptionalVisibilityViewport: () => ({ camera: { z: zoom } }),
    spatialLodLevelForZoom: (z: number) => z <= 0.28 ? 'map' : z <= 0.5 ? 'mid' : 'full',
    isDeckPresentationActive: (_editor: unknown, id: string) => active && id === 'shape:deck',
  })
  const root = createRoot(document.getElementById('root')!)
  const render = () => React.act(async () => root.render(<Render shape={{ id: 'shape:deck', props: { url: '/deck?_tldaDeck=1' } }} />))
  try {
    await render()
    const frame = document.querySelector('iframe')
    assert.ok(frame)
    for (const nextZoom of [0.0945578, 0.8, 0.4, 0.28, 0.0945578]) {
      zoom = nextZoom
      await render()
      assert.ok(document.querySelector('iframe') === frame, `same iframe at presentation zoom ${zoom}`)
      assert.ok(!document.querySelector('[data-mid-level]'), 'presentation stays fully rendered')
    }
    assert.equal(mounts, 1, 'threshold crossings never reload the deck')
    active = false
    await render()
    assert.ok(!document.querySelector('iframe'))
    assert.ok(document.querySelector('[data-map-placeholder]'), 'map LOD returns after leaving presentation')
    zoom = 0.4
    await render()
    assert.ok(document.querySelector('iframe'))
    assert.ok(document.querySelector('[data-mid-level]'), 'ordinary mid zoom keeps its existing sketch')
    active = true
    viewportId = 'clip-panel'
    zoom = 0.0945578
    await render()
    assert.ok(document.querySelector('[data-map-placeholder]'), 'canvas presentation does not override a panel viewport')
  } finally {
    await React.act(async () => root.unmount())
    dom.window.close()
  }
})

test('presentation survives camera adjustments and releases only on explicit departure', () => {
  const events = new EventEmitter()
  const editor = events as unknown as Editor
  const other = new EventEmitter() as unknown as Editor
  const active = computed('deck-presentation-test', () => isDeckPresentationActive(editor, 'shape:deck'))
  assert.equal(active.get(), false, 'initial read subscribes before the first navigation')
  for (let i = 0; i < 3; i++) {
    events.emit('stop-camera-animation') // what setCamera does before a new navigation
    keepDeckPresentation(editor, 'shape:deck')
    assert.equal(active.get(), true)
    assert.equal(isDeckPresentationActive(other, 'shape:deck'), false)
    assert.equal(isDeckPresentationActive(editor, 'shape:other'), false)
    assert.equal(events.listenerCount('stop-camera-animation'), 0)
  }
  events.emit('stop-camera-animation') // ordinary pan, pinch, or wheel input
  assert.equal(active.get(), true, 'adjusting the camera does not end presentation')
  const saved = deckPresentation(editor)!
  releaseDeckPresentation(editor, '')
  assert.equal(active.get(), true, 'an empty scoped owner is not a wildcard')
  keepDeckPresentation(editor, 'shape:writing', '')
  assert.equal(active.get(), true, 'a page-less navigator cannot claim another frame')
  releaseDeckPresentation(editor) // explicit Project → map
  assert.equal(active.get(), false)
  keepDeckPresentation(editor, saved.shapeId, saved.ownerShapeId) // explicit return
  assert.equal(active.get(), true)
  keepDeckPresentation(editor, 'shape:writing', 'shape:deck')
  assert.equal(active.get(), false)
  assert.equal(isDeckPresentationActive(editor, 'shape:writing'), true)
  releaseDeckPresentation(editor, 'shape:other')
  assert.equal(isDeckPresentationActive(editor, 'shape:writing'), true, 'another owner cannot release Writing')
  releaseDeckPresentation(editor, 'shape:deck')
  assert.equal(isDeckPresentationActive(editor, 'shape:writing'), false, 'canonical owner unmount releases Writing too')
  assert.equal(events.listenerCount('stop-camera-animation'), 0)
})

test('the shipped Project map round trip restores the presented slide and departure clears it', () => {
  const worldSource = readFileSync(new URL('../src/spatialDocumentWorld.ts', import.meta.url), 'utf8')
  const world = ts.createSourceFile('world.ts', worldSource, ts.ScriptTarget.Latest, true)
  const names = new Set(['spatialWorldBounds', 'zoomToSpatialWorld', 'saveSpatialMapView', 'getSavedSpatialMapView', 'clearSavedSpatialMapView', 'openSpatialDocument'])
  const functions = world.statements.filter(node => ts.isFunctionDeclaration(node) && names.has(node.name?.text || ''))
  assert.equal(functions.length, names.size)
  let camera = { x: -56219.6763, y: 12, z: 0.0945578 }
  const original = { ...camera }
  const node = { id: 'primary', bounds: { x: 0, y: 0, w: 63210, h: 8796 }, documentRef: { kind: 'primary' } }
  const editor = {
    getCamera: () => camera,
    getViewportScreenBounds: () => ({ w: 1200, h: 834 }),
    getViewportPageBounds: () => ({ x: -camera.x, w: 1200 / camera.z }),
    setCamera: (next: typeof camera) => { camera = { ...next }; context.zoom = camera.z },
  }
  const context: Record<string, any> = {
    editor, nodes: [node], zoom: camera.z,
    SPATIAL_MAP_MIN_ZOOM: 0.001, SPATIAL_MAP_ZOOM: 0.28,
    savedSpatialMapViews: new WeakMap(), deckPresentation, keepDeckPresentation, releaseDeckPresentation,
    useCallback: (fn: () => void) => fn, currentSpatialDocument: () => node,
    wrapFleetLayoutAroundDocument: () => ({ dx: 0, dy: 0, moves: [] }),
    arrivalCameraX, arrivalReadingOffset, cameraYForReadingOffset, readingOffsetOf,
    dispatchFleetHudWrap: () => assert.fail('no panel movement in this round trip'),
  }
  vm.createContext(context)
  const worldCode = functions.map(node => node.getText(world).replace(/^export /, '')).join('\n')
  vm.runInContext(ts.transpileModule(worldCode, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context)
  const panelSource = readFileSync(new URL('../src/panels/ProjectTab.tsx', import.meta.url), 'utf8')
  const panel = ts.createSourceFile('panel.tsx', panelSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let toggle: ts.VariableDeclaration | undefined
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(panel) === 'toggleMap') toggle = node
    ts.forEachChild(node, visit)
  }
  visit(panel)
  assert.ok(toggle, 'shipped map callback found')
  const toggleCode = ts.transpileModule(`const ${toggle.getText(panel)}; toggleMap`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const toggleMap = vm.runInContext(toggleCode, context)
  keepDeckPresentation(editor as unknown as Editor, 'shape:writing', 'shape:deck')
  toggleMap()
  assert.equal(deckPresentation(editor as unknown as Editor), null, 'explicit map departure releases the frame')
  assert.ok(camera.z < 0.28)
  toggleMap()
  assert.deepEqual(camera, original, 'return preserves the adjusted reading camera')
  assert.deepEqual(deckPresentation(editor as unknown as Editor), { shapeId: 'shape:writing', ownerShapeId: 'shape:deck' })
  assert.equal(context.getSavedSpatialMapView(editor), undefined)
  const other = { ...node, id: 'other', bounds: { ...node.bounds, x: 90000 } }
  context.openSpatialDocument(editor, node, other, camera, { read: () => null, write: () => {} })
  assert.equal(deckPresentation(editor as unknown as Editor), null, 'opening another document departs presentation')
})
