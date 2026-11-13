import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { deckLayout, documentForFit, fitZoomForBox, slideCamera } from '../src/loaders/deckLayout.ts'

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

function scenario(writingInView = false) {
  const width = 1290, height = 1000, x = 23220
  const slides = [0, 1, 2].map(i => ({ index: i, indexh: i, indexv: 0 }))
  const document = { name: 'example-deck', pages: [{ shapeId: 'deck', bounds: { x, y: 0 } }], deckLayout: deckLayout(slides, { width, height }) }
  let current = 2
  let camera = { x: -26058, y: 12, z: 0.8 }
  const calls = []
  const before = { camera: { ...camera } }
  const editor = {
    getCamera: () => ({ ...camera }),
    getViewportScreenBounds: () => ({ width: 1534, height: 834 }),
    setCamera: (next, opts) => { calls.push({ camera: next, animated: !!opts?.animation }); camera = next },
  }
  const context = {
    editor, document, totalSlides: 3, get currentSlide() { return current }, writingInView,
    useCallback: fn => fn, console,
    reportedRectsRef: { current: null }, deckLoads: 0,
    lastNavTargetRef: { current: null }, applyingRemoteSlideRef: { current: false },
    setCurrentSlide: i => { current = i }, storeSlide() {}, deckPositionKey() {}, setFragmentInfo() {}, resetSlideFragmentsToStart() {},
    documentForFit, fitZoomForBox, slideCamera, DECK_FRAME_OUTSET: 12, fragmentState: new Map(), fragmentKeyForBox: () => 'k',
    getDeckSyncShapeId: () => null, getRole: () => 'viewer', broadcastSlideIndex() {},
    slideIframe: () => ({ contentWindow: { postMessage() {} } }), postSlideGoto() {}, postFragmentGoto() {}, keepDeckPresentation() {},
    spatialDeckStripInView: () => writingInView ? { shape: { id: 'deck-writing' } } : null,
    twoMarginViewBeforeSwitch: () => { calls.push({ capture: true }); return before },
    suppressFleetHudCameraTracking: () => calls.push({ suppress: true }),
    carryTwoMarginView: (from, target) => calls.push({ turn: true, from, target }),
  }
  const compiled = ts.transpileModule([
    production('slideBoxes'), production('navigateToSlide'), production('previewBoxes'),
    'const controlBoxes = () => previewBoxes()',
    production('goToSlide'), production('showPreview'),
    'globalThis.goToSlide = goToSlide; globalThis.showPreview = showPreview',
  ].join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  runInNewContext(compiled, context)
  return { context, calls, before, current: () => current }
}

test('horizontal navigation stays on the HUD pinned axis without moving panels', () => {
  const run = scenario()
  run.context.goToSlide(1)
  assert.equal(run.current(), 1)
  assert.equal(run.calls.filter(c => c.turn || c.capture || c.suppress).length, 0)
  assert.equal(run.calls.find(c => c.camera).animated, true)
})

test('changing direction turns margins once after the camera fit', () => {
  const run = scenario(true)
  run.context.showPreview()
  const turnAt = run.calls.findIndex(c => c.turn)
  const cameraAt = run.calls.findIndex(c => c.camera)
  assert.ok(turnAt > cameraAt)
  assert.equal(run.calls.filter(c => c.turn).length, 1)
  assert.equal(run.calls[turnAt].from, run.before)
  assert.ok(run.calls[turnAt].target.width > 0 && run.calls[turnAt].target.height > 0)
  assert.equal(run.calls[cameraAt].animated, false)
  assert.ok(run.calls.findIndex(c => c.suppress) < cameraAt)
})
