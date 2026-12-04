import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/overlays/AnnotationViewer.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('AnnotationViewer.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const names = ['handleGo', 'enterView', 'handleBack', 'handleForward', 'closeViewer']
const callbacks = new Map()
function visit(node) {
  if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(ast))) callbacks.set(node.name.getText(ast), node.initializer.getText(ast))
  ts.forEachChild(node, visit)
}
visit(ast)
const compiled = ts.transpileModule(names.map(name => `const ${name} = ${callbacks.get(name)};`).join('\n')
  + '\nexports.handlers = { handleGo, handleBack, handleForward, closeViewer };', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

// Run the actual wired callbacks with only editor/transport boundaries replaced.
// These are unit controls; no rendered application acceptance is claimed here.
function harness({ frame = { href: '/docs/other/deck.html#claim:frame-2' }, hud = false, open } = {}) {
  let camera = { x: 10, y: 20, z: 1.5 }, selection = ['shape:before'], page = 'page:current'
  const shapes = new Map([['shape:opened', { id: 'shape:opened', type: hud ? 'fleet-docview' : 'inline-doc' }], ['shape:before', { id: 'shape:before' }]])
  const calls = { tabs: [], departures: 0, opens: 0, activated: [], deck: [], hides: 0 }
  const state = { viewer: 'pinned', opening: false, error: null, depth: { back: 0, forward: 0 } }
  const back = { current: [] }, forward = { current: [] }, openingRef = { current: false }, sequence = { current: 0 }
  const editor = {
    markHistoryStoppingPoint() {},
    getCamera: () => camera,
    getCurrentPageId: () => page,
    setCurrentPage: id => { page = id },
    getShape: id => shapes.get(id),
    getShapePageBounds: () => ({ x: 400, y: 500, w: 520, h: 420, center: { x: 660, y: 710 } }),
    getSelectedShapeIds: () => [...selection],
    setSelectedShapes: ids => { selection = ids },
    select: id => { selection = [id] },
    centerOnPoint: point => { camera = { x: -point.x, y: -point.y, z: camera.z } },
    setCamera: cam => { camera = { ...cam } },
    getViewportPageBounds: () => ({ w: 1000, h: 700 }),
    store: { remove() {} },
  }
  const exports = {}
  const data = frame ? { frame, label: 'addressed document' } : {
    bounds: { x: 400, y: 500, w: 520, h: 420 }, shapeIds: ['shape:opened'], useFullBounds: true,
    deckPlace: { shapeId: 'shape:opened', indexh: 2, indexv: 0, step: 1 },
  }
  runInNewContext(compiled, {
    exports, data, mainEditor: editor, targetBounds: data.bounds, size: { w: 650, h: 450 },
    openingRef, openSequenceRef: sequence, prevViewStackRef: back, forwardViewStackRef: forward,
    useCallback: fn => fn, stopEventPropagation() {},
    setOpening: value => { state.opening = value }, setOpenError: value => { state.error = value },
    setState: value => { state.viewer = value }, setData() {},
    dispatchManagedAnnotationViewerHide: () => { calls.hides++ },
    syncNavDepth: () => { state.depth = { back: back.current.length, forward: forward.current.length } },
    openAnnotationFrame: async (...args) => { calls.opens++; return open ? open(...args) : { shapeId: 'shape:opened' } },
    recordPlaceDeparture: () => calls.departures++,
    currentSpatialDocument: () => ({ id: 'shape:source' }),
    spatialWorldDocuments: () => [{ id: 'shape:source' }, { id: 'shape:opened' }],
    activateSpatialDocument: (_editor, from, to) => calls.activated.push([from.id, to.id]),
    recordSpatialTraversalToShape() {}, sendCanvasPageShapesToBack() {}, suppressFleetHudCameraTracking() {},
    goToDeckPlace: place => calls.deck.push(place), getHudEditor: () => hud ? editor : null,
    window: { innerWidth: 1200, innerHeight: 900, setTimeout() {}, open: (...args) => calls.tabs.push(args) },
  })
  return { ...exports.handlers, calls, state, back, forward, editor, sequence }
}

test('the pinned Go control is wired to the tested action and errors have an in-place alert', () => {
  assert.match(source, /onClick=\{state === 'pinned' \? handleGo : handleBack\}/)
  assert.match(source, /openError && <div[^>]+role="alert"/)
  assert.match(source, /disabled=\{opening\}/)
})

test('frame Go opens in the workspace, then Back/Forward restore previous and destination views', async () => {
  const h = harness()
  const before = { ...h.editor.getCamera() }
  await h.handleGo({})
  assert.equal(h.calls.tabs.length, 0, 'Go must never open a browser tab')
  assert.equal(h.calls.opens, 1)
  assert.equal(h.state.viewer, 'navigated')
  assert.equal(h.calls.departures, 1)
  assert.deepEqual(h.state.depth, { back: 1, forward: 0 })
  const destination = { ...h.editor.getCamera() }
  assert.notDeepEqual(destination, before)
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:opened'])
  h.handleBack({})
  assert.deepEqual(h.editor.getCamera(), before)
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:before'])
  assert.deepEqual(h.state.depth, { back: 0, forward: 1 })
  h.handleForward({})
  assert.deepEqual(h.editor.getCamera(), destination)
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:opened'])
  assert.equal(h.editor.getCurrentPageId(), 'page:current')
})

test('a native Markdown HUD panel uses its established placement and restores selection on Back', async () => {
  const h = harness({ hud: true })
  const before = { ...h.editor.getCamera() }
  await h.handleGo({})
  assert.deepEqual(h.editor.getCamera(), before, 'document-camera movement cannot focus a HUD panel')
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:opened'])
  h.handleBack({})
  assert.deepEqual(h.editor.getSelectedShapeIds(), ['shape:before'])
  assert.equal(h.calls.tabs.length, 0)
})

test('failed Go stays pinned, reports the specific failure and creates no return history', async () => {
  const h = harness({ open: async () => { throw new Error('The recorded page answered HTTP 404.') } })
  await h.handleGo({})
  assert.match(h.state.error, /recorded page answered HTTP 404/)
  assert.equal(h.state.viewer, 'pinned')
  assert.equal(h.state.opening, false)
  assert.equal(h.back.current.length, 0)
  assert.equal(h.calls.departures, 0)
  assert.equal(h.calls.tabs.length, 0)
})

test('pending Go cannot duplicate the open or navigate after the preview closes', async () => {
  let finish
  const h = harness({ open: () => new Promise(resolve => { finish = resolve }) })
  const first = h.handleGo({})
  await h.handleGo({})
  assert.equal(h.calls.opens, 1)
  h.closeViewer()
  finish({ shapeId: 'shape:opened' })
  await first
  assert.equal(h.state.viewer, 'hovering')
  assert.equal(h.calls.departures, 0)
  assert.equal(h.back.current.length, 0)
})

test('existing-canvas Go retains spatial activation, deck step and camera-only return', async () => {
  const h = harness({ frame: null })
  const before = { ...h.editor.getCamera() }
  await h.handleGo({})
  assert.equal(h.calls.opens, 0)
  assert.equal(h.calls.tabs.length, 0)
  assert.equal(h.calls.deck[0].step, 1)
  assert.deepEqual(h.calls.activated[0], ['shape:source', 'shape:opened'])
  assert.equal(h.back.current[0].selectedShapeIds, undefined, 'existing canvas history is unchanged')
  h.handleBack({})
  assert.deepEqual(h.editor.getCamera(), before)
})

test('external-tab Go dismisses the viewer cleanly without moving the camera or requiring a canvas card', async () => {
  const h = harness({ open: async () => ({ externalUrl: 'https://app.example.test/docs/other/deck.html#claim:frame-2' }) })
  const before = { ...h.editor.getCamera() }
  await h.handleGo({})
  assert.equal(h.calls.opens, 1)
  assert.equal(h.calls.hides, 1)
  assert.equal(h.state.viewer, 'hovering')
  assert.equal(h.state.error, null)
  assert.equal(h.calls.departures, 0)
  assert.equal(h.back.current.length, 0)
  assert.deepEqual(h.editor.getCamera(), before)
})
