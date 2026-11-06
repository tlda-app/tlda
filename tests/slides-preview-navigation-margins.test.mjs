import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { deckLayout, documentForFit, fitZoomForBox } from '../src/loaders/deckLayout.ts'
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

// A horizontal preview deck on slide 3 with both shared margins beside it,
// driven through the production goToSlide / showPreview / carry path.
function scenario({ shared = true, missingBounds = false, viewingWriting = false } = {}) {
  const width = 1290, height = 1000, x = 23220
  const slides = [0, 1, 2].map(i => ({ index: i, indexh: i, indexv: 0 }))
  const document = { name: 'example-deck', pages: [{ shapeId: 'deck', bounds: { x, y: 0 } }], deckLayout: deckLayout(slides, { width, height }) }
  const boxes = () => document.deckLayout.rects.map(r => ({ x: x + r.x, width: r.width }))
  const z = 834 / 1024
  let current = 2
  const slideLeft = () => boxes()[current].x
  const viewedLeft = () => {
    const centre = -camera.x + 1534 / camera.z / 2
    return boxes().reduce((best, box) => Math.abs(box.x + width / 2 - centre) < Math.abs(best.x + width / 2 - centre) ? box : best).x
  }
  let camera = { x: -slideLeft() + (1534 / z - width) / 2, y: 12, z }
  const panels = [
    { id: 'near', type: 'fleet-docview', x: slideLeft() - 35 - 467, y: -752, props: { w: 467 }, meta: { fleetLayout: shared ? 'both-margins' : '3-col' } },
    { id: 'far', type: 'fleet-source-editor', x: slideLeft() + width + 35, y: -1200, props: { w: 701 }, meta: { fleetLayout: shared ? 'both-margins' : '3-col' } },
  ]
  const offsets = () => panels.map(p => p.x - slideLeft())
  const initialOffsets = offsets()
  let anchor = { panOffset: (slideLeft() + camera.x) * camera.z - slideLeft(), cameraY: 1300 }
  const calls = []
  const wrapModule = { exports: {} }
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/shapes/fleet-layout-wrap.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { module: wrapModule, exports: wrapModule.exports, require: () => ({ isMyFleetShape: () => true }) })
  const editor = {
    getCurrentPageShapes: () => panels,
    getShapePageBounds: id => ({ w: panels.find(p => p.id === id).props.w }),
    getCamera: () => ({ ...camera }),
    getViewportScreenBounds: () => ({ width: 1534, height: 834 }),
    setCamera: (next, opts) => { calls.push({ setCamera: !!opts?.animation }); camera = { ...next } },
    updateShapes: moves => moves.forEach(move => Object.assign(panels.find(p => p.id === move.id), move)),
    run: fn => fn(),
  }
  const context = {
    editor, document, totalSlides: 3, get currentSlide() { return current },
    useCallback: fn => fn,
    reportedRectsRef: { current: null }, deckLoads: 0,
    lastNavTargetRef: { current: null }, applyingRemoteSlideRef: { current: false },
    setCurrentSlide: i => { current = i }, storeSlide() {}, deckPositionKey() {}, setFragmentInfo() {}, resetSlideFragmentsToStart() {},
    documentForFit, fitZoomForBox, DECK_FRAME_OUTSET: 12, fragmentState: new Map(), fragmentKeyForBox: () => 'k',
    getDeckSyncShapeId: () => null, getRole: () => 'viewer', broadcastSlideIndex() {},
    slideIframe: () => ({ contentWindow: { postMessage() {} } }), keepDeckPresentation() {},
    spatialDeckStripInView: () => viewingWriting ? { shape: { id: 'deck-writing' } } : null,
    // Like getFleetLayoutDocumentBounds: the slide actually in view, read from
    // the camera, not the navigator's React state (already set to the target).
    twoMarginViewBeforeSwitch: () => !shared ? undefined : missingBounds ? null
      : { bounds: { minLeft: viewedLeft(), maxRight: viewedLeft() + width }, camera: { ...camera } },
    suppressFleetHudCameraTracking: () => calls.push({ suppress: true }),
    isTwoMarginLayoutShape,
    wrapFleetLayoutAroundDocument: (...args) => { calls.push({ wrap: true }); return wrapModule.exports.wrapFleetLayoutAroundDocument(...args) },
    dispatchFleetHudWrap: detail => { anchor = translateFleetHudAnchorForDocumentWrap({ flowAxis: 'y', baseAnchor: anchor, ...detail }) },
  }
  const compiled = ts.transpileModule([
    production('slideBoxes'), production('navigateToSlide'), production('carryTwoMarginView'),
    production('previewBoxes'),
    'const controlBoxes = () => previewBoxes()',
    production('goToSlide'), production('showPreview'),
    'globalThis.goToSlide = goToSlide; globalThis.showPreview = showPreview',
  ].join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  context.console = { warn: (...args) => calls.push({ warn: args[0], detail: args[1] }) }
  runInNewContext(compiled, context)
  return {
    previous: () => context.goToSlide(current - 1),
    showPreview: () => context.showPreview(),
    state: () => ({ current, offsets: offsets(), initialOffsets, calls, anchor, camera }),
  }
}

test('preview Previous keeps both shared margins at the chosen offset beside the destination slide', () => {
  const run = scenario()
  run.previous()
  const { current, offsets, initialOffsets, calls } = run.state()
  assert.equal(current, 1)
  assert.deepEqual(offsets, initialOffsets, 'margins sit beside slide 2 exactly as they sat beside slide 3')
  assert.deepEqual(calls.filter(c => c.wrap).length, 1, 'carried once')
  const suppressAt = calls.findIndex(c => c.suppress), cameraAt = calls.findIndex(c => 'setCamera' in c)
  assert.ok(suppressAt >= 0 && suppressAt < cameraAt, 'tracking suppressed before the camera moves, so the move is not saved as a pan')
  assert.equal(calls[cameraAt].setCamera, false, 'immediate: the carry and the wrap rebase read the camera this move sets')
})

test('other presets keep the animated slide move and are not carried', () => {
  const run = scenario({ shared: false })
  const before = run.state().offsets
  run.previous()
  const { calls } = run.state()
  assert.equal(calls.filter(c => c.wrap).length, 0)
  assert.equal(calls.filter(c => c.suppress).length, 0)
  assert.equal(calls.find(c => 'setCamera' in c).setCamera, true, 'animation retained')
  assert.notDeepEqual(run.state().offsets, before.map(o => o), 'unchanged ride behavior: panels stay in place in page space')
})

test('showPreview carries the margins exactly once', () => {
  const run = scenario({ viewingWriting: true })
  run.showPreview()
  assert.equal(run.state().calls.filter(c => c.wrap).length, 1)
})

test('unavailable slide bounds still navigate, uncarried, but never saved as a pan', () => {
  const run = scenario({ missingBounds: true })
  run.previous()
  const { current, calls } = run.state()
  assert.equal(current, 1, 'navigation is not blocked')
  assert.equal(calls.filter(c => c.wrap).length, 0)
  const suppressAt = calls.findIndex(c => c.suppress), cameraAt = calls.findIndex(c => 'setCamera' in c)
  assert.ok(suppressAt >= 0 && suppressAt < cameraAt, 'tracking suppressed before the camera moves even without a carry')
  const warnAt = calls.findIndex(c => c.warn)
  assert.ok(warnAt > cameraAt && calls[warnAt].detail.navigated === true, 'the warning reports the actual navigation outcome, after it')
})

// Which margin a pane is in is a screen fact. The HUD camera places panels at
// screen = (shape.x + hud.x) * hud.z; a user who has panned the panes away from
// their default leaves shape x far from the slide's page x. Slide 3 is taller,
// so its fit zoom differs from slide 2's and the left and right edges move by
// different amounts: the per-panel delta shows which edge each panel followed.
function sideScenario({ displaced }) {
  const width = 1290, height = 1000, x = 23220
  const slides = [0, 1, 2].map(i => ({ index: i, indexh: i, indexv: 0 }))
  const document = { name: 'example-deck', pages: [{ shapeId: 'deck', bounds: { x, y: 0 } }], deckLayout: deckLayout(slides, { width, height }) }
  const grown = deckLayout(slides.map((s, i) => ({ ...s, measuredHeight: i === 2 ? 1059 : 1000 })), { width, height }).rects
  const box = i => ({ x: x + document.deckLayout.rects[i].x, width })
  let current = 2
  const fit = i => { const z = fitZoomForBox({ width: 1534, height: 834 }, { width, height: grown[i].height }, 12); return { x: -box(i).x + (1534 / z - width) / 2, y: 12, z } }
  let camera = fit(2)
  const screenLeft = () => (box(current).x + camera.x) * camera.z
  // Panels in the panels' own frame; D shifts that frame without moving them on screen.
  const D = displaced ? 16508 : 0
  let hud = { x: screenLeft() - box(2).x - D, z: 1 }
  const panels = displaced
    ? [ // both left of the slide on screen, as in the retained run
        { id: 'docview', type: 'fleet-docview', x: box(2).x + D - 1734, y: 548, props: { w: 467 }, meta: { fleetLayout: 'both-margins' } },
        { id: 'editor', type: 'fleet-source-editor', x: box(2).x + D - 204, y: 100, props: { w: 701 }, meta: { fleetLayout: 'both-margins' } },
      ]
    : [ // ordinary two margins: DocView left, editor right
        { id: 'docview', type: 'fleet-docview', x: box(2).x - 35 - 467, y: 548, props: { w: 467 }, meta: { fleetLayout: 'both-margins' } },
        { id: 'editor', type: 'fleet-source-editor', x: box(2).x + width * camera.z + 35, y: 100, props: { w: 701 }, meta: { fleetLayout: 'both-margins' } },
      ]
  const start = Object.fromEntries(panels.map(p => [p.id, p.x]))
  const onScreenLeft = Object.fromEntries(panels.map(p => [p.id, (p.x + hud.x) * hud.z + p.props.w / 2 < screenLeft() + width * camera.z / 2]))
  let plan = null
  const wrapModule = { exports: {} }
  runInNewContext(ts.transpileModule(readFileSync(new URL('../src/shapes/fleet-layout-wrap.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { module: wrapModule, exports: wrapModule.exports, require: () => ({ isMyFleetShape: () => true }) })
  const editor = {
    getCurrentPageShapes: () => panels,
    getShapePageBounds: id => ({ w: panels.find(p => p.id === id).props.w }),
    getCamera: () => ({ ...camera }),
    getViewportScreenBounds: () => ({ width: 1534, height: 834 }),
    setCamera: next => { camera = { ...next } },
    updateShapes: moves => moves.forEach(move => Object.assign(panels.find(p => p.id === move.id), move)),
    run: fn => fn(),
  }
  const context = {
    editor, document, totalSlides: 3, get currentSlide() { return current },
    useCallback: fn => fn, console: { warn() {} },
    reportedRectsRef: { current: grown }, deckLoads: 0,
    lastNavTargetRef: { current: null }, applyingRemoteSlideRef: { current: false },
    setCurrentSlide: i => { current = i }, storeSlide() {}, deckPositionKey() {}, setFragmentInfo() {}, resetSlideFragmentsToStart() {},
    documentForFit, fitZoomForBox, DECK_FRAME_OUTSET: 12, fragmentState: new Map(), fragmentKeyForBox: () => 'k',
    getDeckSyncShapeId: () => null, getRole: () => 'viewer', broadcastSlideIndex() {},
    slideIframe: () => ({ contentWindow: { postMessage() {} } }), keepDeckPresentation() {}, spatialDeckStripInView: () => null,
    // As production: the viewed slide's page bounds, the camera and the HUD camera, before the move.
    twoMarginViewBeforeSwitch: () => ({ bounds: { minLeft: box(2).x, maxRight: box(2).x + width }, camera: { ...camera }, hud: { ...hud } }),
    suppressFleetHudCameraTracking() {}, isTwoMarginLayoutShape,
    wrapFleetLayoutAroundDocument: (...args) => (plan = wrapModule.exports.wrapFleetLayoutAroundDocument(...args), plan),
    dispatchFleetHudWrap() {},
  }
  runInNewContext(ts.transpileModule([
    production('slideBoxes'), production('navigateToSlide'), production('carryTwoMarginView'),
    production('previewBoxes'), 'const controlBoxes = () => previewBoxes()',
    production('goToSlide'), 'globalThis.goToSlide = goToSlide',
  ].join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, context)
  context.goToSlide(1)
  const left = plan.dx, right = plan.dx + (width * camera.z - width * fit(2).z)
  return { onScreenLeft, followed: Object.fromEntries(panels.map(p => [p.id, Math.abs(p.x - start[p.id] - left) < 1e-6 ? 'left' : Math.abs(p.x - start[p.id] - right) < 1e-6 ? 'right' : 'other'])), edgesDiffer: Math.abs(left - right) > 1 }
}

test('ordinary two margins: the left pane follows the left edge and the right pane the right edge', () => {
  const { onScreenLeft, followed, edgesDiffer } = sideScenario({ displaced: false })
  assert.ok(edgesDiffer, 'zoom changes between the slides, so the two edges move differently')
  assert.deepEqual(onScreenLeft, { docview: true, editor: false })
  assert.deepEqual(followed, { docview: 'left', editor: 'right' })
})

test('panes panned away from their default follow the edge they are beside on screen', () => {
  const { onScreenLeft, followed, edgesDiffer } = sideScenario({ displaced: true })
  assert.ok(edgesDiffer)
  assert.deepEqual(onScreenLeft, { docview: true, editor: true }, 'the retained run: both panes left of the slide on screen')
  assert.deepEqual(followed, { docview: 'left', editor: 'left' })
})
