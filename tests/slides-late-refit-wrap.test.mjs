import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { deckLayout, documentForFit, fitZoomForBox, slideCamera, withMeasuredHeights } from '../src/loaders/deckLayout.ts'
import { isDeckWritingShape } from '../src/loaders/deckWriting.ts'
import { isTwoMarginLayoutShape } from '../src/shapes/fleet-layout-plan.ts'
import { translateFleetHudAnchorForDocumentWrap } from '../src/overlays/fleet-hud-anchor.ts'

const source = readFileSync(new URL('../src/SlidesNavigator.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('SlidesNavigator.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function production(name) {
  let found
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(ast)
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name) found = `const ${node.getText(ast)}`
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(found, `production ${name} exists`)
  return found
}

function scenario({ shared = true, userMoved = false, viewingWriting = false, missingBounds = false } = {}) {
  const width = 1290, height = 1000, x = 23220
  const slides = [{ index: 0, indexh: 0, indexv: 0 }]
  const document = { name: 'example-deck', pages: [{ shapeId: 'deck', bounds: { x, y: 0 } }], deckLayout: deckLayout(slides, { width, height }) }
  let camera = { x: -x + (1534 / (834 / 1024) - width) / 2, y: 12, z: 834 / 1024 }
  const initialCamera = { ...camera }
  if (userMoved) camera.x += 50
  const panels = [
    { id: 'near', type: 'fleet-docview', x: x - 35 - 467, y: -752, props: { w: 467 }, meta: { fleetLayout: shared ? 'both-margins' : '3-col' } },
    { id: 'far', type: 'fleet-source-editor', x: x + width * camera.z + 35, y: -1200, props: { w: 701 }, meta: { fleetLayout: shared ? 'both-margins' : '3-col' } },
  ]
  const originalPanels = panels.map(p => ({ x: p.x, y: p.y }))
  let anchor = { panOffset: (x + camera.x) * camera.z - x, cameraY: 1300 }
  let wraps = 0, fits = 0
  const frame = { contentWindow: { postMessage() {} } }
  const wrapModule = { exports: {} }
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/shapes/fleet-layout-wrap.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { module: wrapModule, exports: wrapModule.exports, require: () => ({ isMyFleetShape: () => true }) })
  const editor = {
    getShape: () => ({ id: 'deck', type: 'html-page' }),
    getCurrentPageShapes: () => panels,
    getShapePageBounds: id => ({ w: panels.find(p => p.id === id).props.w }),
    getCamera: () => ({ ...camera }),
    getViewportScreenBounds: () => ({ width: 1534, height: 834 }),
    setCamera: next => { camera = { ...next }; fits++ },
    updateShapes: moves => moves.forEach(move => Object.assign(panels.find(p => p.id === move.id), move)),
    run: fn => fn(),
  }
  const context = {
    editor, document, currentSlide: 0, totalSlides: 1,
    reportedRectsRef: { current: null }, writingRectsRef: { current: null }, pendingWritingFragmentRef: { current: null },
    // The extent handler now runs the production previewBoxes and
    // noteRectSources, so the scope carries what those need.
    useCallback: fn => fn, deckLoads: 0, warnedMismatchRef: { current: null },
    setRectSourceMismatch() {}, console: { warn() {} },
    landingResolvedRef: { current: null }, lastFitHeightsRef: { current: [1000] }, lastNavTargetRef: { current: initialCamera },
    setDeckLoads() {}, setCurrentSlide() {}, storeSlide() {}, deckPositionKey() {}, resolveInitialSlide() {},
    deckLayout, withMeasuredHeights, documentForFit, fitZoomForBox, slideCamera, DECK_FRAME_OUTSET: 12,
    slideIframe: () => frame, postSlideGoto: (_id, at) => frame.contentWindow?.postMessage({ type: 'tlda-slide-goto', indexh: at.indexh, indexv: at.indexv ?? 0 }, '*'),
    keepDeckPresentation() {}, isDeckWritingShape, fragmentState: new Map(), fragmentKeyForSlide() {},
    spatialDeckStripInView: () => viewingWriting ? { shape: { type: 'html-page', meta: { managedKind: 'deck-writing', canonicalDeckShapeId: 'deck' } } } : null,
    twoMarginViewBeforeSwitch: () => !shared ? undefined : missingBounds ? null : { bounds: { minLeft: x, maxRight: x + width }, camera: { ...camera } },
    isTwoMarginLayoutShape,
    wrapFleetLayoutAroundDocument: (...args) => { wraps++; return wrapModule.exports.wrapFleetLayoutAroundDocument(...args) },
    dispatchFleetHudWrap: detail => { anchor = translateFleetHudAnchorForDocumentWrap({ flowAxis: 'y', baseAnchor: anchor, ...detail }) },
  }
  const compiled = ts.transpileModule([
    production('slideBoxes'), production('navigateToSlide'), production('carryTwoMarginView'),
    production('previewBoxes'), production('noteRectSources'), production('onDeckExtent'),
    'globalThis.handleExtent = onDeckExtent',
  ].join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  runInNewContext(compiled, context)
  return {
    extent(contentHeight) { context.handleExtent({ source: frame.contentWindow, data: { type: 'tlda-deck-extent', shapeId: 'deck', width, height, slides: [{ ...slides[0], contentHeight }] } }) },
    state() { return { camera: { ...camera }, anchor, wraps, fits, panels: panels.map(p => ({ x: p.x, y: p.y })), gap: panels[1].x - panels[0].x - panels[0].props.w, projectedWidth: width * camera.z } },
    originalPanels,
  }
}

test('late measured-height refits keep both shared margins around the projected slide width', () => {
  const run = scenario()
  for (const height of [1059, 1034]) {
    run.extent(height)
    const state = run.state()
    assert.ok(Math.abs(state.gap - state.projectedWidth - 70) < 1e-7, 'late refit must resize the space between side margins')
  }
  assert.equal(run.state().wraps, 2)
})

test('late extent does not move a camera the reader has panned', () => {
  const run = scenario({ userMoved: true }), before = run.state()
  run.extent(1059)
  assert.deepEqual(run.state(), before)
})

test('a background preview extent does not refit the active Writing view', () => {
  const run = scenario({ viewingWriting: true }), before = run.state()
  run.extent(1059)
  assert.deepEqual(run.state(), before)
})

test('other presets retain their existing camera refit without a shared-margin wrap', () => {
  const run = scenario({ shared: false })
  run.extent(1059)
  assert.equal(run.state().fits, 1)
  assert.equal(run.state().wraps, 0)
  assert.deepEqual(run.state().panels, run.originalPanels)
})

test('unavailable shared bounds refuse a partial camera-only refit', () => {
  const run = scenario({ missingBounds: true }), before = run.state()
  run.extent(1059)
  assert.deepEqual(run.state(), before)
})
