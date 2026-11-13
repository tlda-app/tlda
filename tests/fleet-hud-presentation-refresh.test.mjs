import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { rebaseFleetHudAnchorOnZoom } from '../src/overlays/fleet-hud-anchor.ts'
import { hudAnyPanelOnScreen } from '../src/overlays/fleet-hud-anchor-rule.ts'
import { deckLayout, documentForFit, fitZoomForBox, slideCamera, withMeasuredHeights } from '../src/loaders/deckLayout.ts'
import { isDeckWritingShape } from '../src/loaders/deckWriting.ts'

// Exact geometry from Skip's live iPad presentation session 6e78233e (2026-11-12).
const VIEWPORT = { width: 1366, height: 954 }
const HUD_VIEWPORT = { w: 1366, h: 954 }
const PANELS = [
  { x: -241, y: -87, w: 382, h: 857 },
  { x: 149, y: -87, w: 382, h: 325 },
  { x: 149, y: 246, w: 382, h: 524 },
  { x: 539, y: -87, w: 762, h: 644 },
  { x: 539, y: 565, w: 762, h: 205 },
  { x: 1309, y: -87, w: 382, h: 857 },
]

test('Bug 1: rebaseFleetHudAnchorOnZoom preserves panel-to-slide gap across simultaneous zoom + pan on reload', () => {
  const lastCam = { x: -42449.31, y: 2133.61, z: 0.98691198 }
  const cam = { x: -42415, y: 12, z: 1 }
  // While panned to y=2133.61 (z=0.98691198), the overlay camera sits at cameraY=896.79:
  // slide top is at screen y = 2133.61 * 0.98691198 = +2105.69, and the top-margin panels
  // sit at screen y = (-87..770) + 896.79 = +809.79..+1666.79 (438.9px above slide top).
  const currentAnchor = { panOffset: 280.17, cameraY: 896.79 }

  // Counterfactual (pre-fix bug): resetting hudBaseCameraRef = cam while keeping
  // currentAnchor untouched zeroes (mainCamera - baseCamera) and freezes cameraY at +896.79,
  // stranding all top-margin panels on top of the slide when cam snaps back to y=12, z=1.
  assert.equal(
    hudAnyPanelOnScreen(currentAnchor, PANELS, HUD_VIEWPORT),
    true,
    'without zoom rebase, freezing currentAnchor at +896.79 strands the HUD panels on screen over the slide',
  )

  const rebased = rebaseFleetHudAnchorOnZoom({
    flowAxis: 'x',
    currentAnchor,
    cam,
    lastCam,
    docNear: 0,
  })
  assert.equal(rebased.panOffset, currentAnchor.panOffset)
  // Screen-space delta of slide near edge (docNear = 0): 12 * 1 - 2133.61 * 0.98691198 = -2093.6853
  assert.ok(
    Math.abs(rebased.cameraY - -1196.8953) < 0.01,
    `expected rebased cameraY ≈ -1196.90, got ${rebased.cameraY}`,
  )
  assert.equal(
    hudAnyPanelOnScreen(rebased, PANELS, HUD_VIEWPORT),
    false,
    'after zoom rebase, all 6 HUD panels remain off screen in the margin above/below the slide',
  )

  // Verify exact screen-space gap invariance between panel far edge (y = 770) and slide top (docNear = 0):
  const gapBefore = (770 + currentAnchor.cameraY) - (0 + lastCam.y) * lastCam.z
  const gapAfter = (770 + rebased.cameraY) - (0 + cam.y) * cam.z
  assert.ok(Math.abs(gapAfter - gapBefore) < 1e-9, 'panelEdgeScreen - docNearScreen is invariant across zoom + pan')
})

test('Bug 1 (vertical flow): rebaseFleetHudAnchorOnZoom translates panOffset along x when flowAxis is y', () => {
  const lastCam = { x: 1400, y: -600, z: 0.8 }
  const cam = { x: 200, y: -600, z: 1 }
  const currentAnchor = { panOffset: 320, cameraY: 48 }
  const docNear = 100
  const rebased = rebaseFleetHudAnchorOnZoom({
    flowAxis: 'y',
    currentAnchor,
    cam,
    lastCam,
    docNear,
  })
  assert.equal(rebased.cameraY, 48)
  const gapBefore = (-400 + currentAnchor.panOffset) - (docNear + lastCam.x) * lastCam.z
  const gapAfter = (-400 + rebased.panOffset) - (docNear + cam.x) * cam.z
  assert.ok(Math.abs(gapAfter - gapBefore) < 1e-9)
})

test('Bug 2a & 2b: SlidesNavigator keeps navKey stable across slide-count growth and ignores unmeasured reload extent bounce', () => {
  const source = readFileSync(new URL('../src/SlidesNavigator.tsx', import.meta.url), 'utf8')
  assert.ok(
    source.includes('const navKey = `${document.name} ${document.pages[0]?.shapeId ?? \'\'}`'),
    'navKey must depend only on document.name and primary shapeId, not parsedSlideCount',
  )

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

  const width = 1290, height = 1000
  const makeSlides = (count, grownIndex = -1, grownHeight = 1144) =>
    Array.from({ length: count }, (_, i) => ({
      index: i,
      indexh: i,
      indexv: 0,
      ...(i === grownIndex ? { contentHeight: grownHeight } : {}),
    }))

  const slides29Measured = makeSlides(29, 28, 1144)
  const initialLayout = deckLayout(withMeasuredHeights(slides29Measured), { width, height })
  const document = {
    name: 'lec14-slides',
    pages: [{ shapeId: 'shape:deck', bounds: { x: 0, y: 0 } }],
    deckLayout: initialLayout,
  }

  let currentSlide = 28
  // Initial settled camera on slide 29 (index 28, height 1144 -> top-aligned at y = 12, z = 1)
  const navCamera = { x: -42415, y: 12, z: 1 }
  let camera = { ...navCamera }
  const cameraMoves = []
  const frame = { contentWindow: { postMessage() {} } }

  const context = {
    editor: {
      getShape: () => ({ id: 'shape:deck', type: 'html-page' }),
      getCamera: () => ({ ...camera }),
      getViewportScreenBounds: () => ({ ...VIEWPORT }),
      setCamera: next => {
        camera = { ...next }
        cameraMoves.push({ ...next })
      },
    },
    document,
    currentSlide,
    totalSlides: 29,
    reportedRectsRef: { current: initialLayout.rects },
    writingRectsRef: { current: null },
    pendingWritingFragmentRef: { current: null },
    useCallback: fn => fn,
    deckLoads: 1,
    warnedMismatchRef: { current: null },
    setRectSourceMismatch() {},
    console: { warn() {} },
    // Already landed on the 29-slide deck with real rects; URL still has an old ?slide=1 param
    landingResolvedRef: { current: { total: 29, rects: true } },
    lastFitHeightsRef: { current: initialLayout.rects.map(r => r.height) },
    lastNavTargetRef: { current: { ...navCamera } },
    setDeckLoads() {},
    setCurrentSlide: next => { currentSlide = next },
    storeSlide() {},
    readStoredSlide: () => 28,
    deckPositionKey: name => `pos:${name}`,
    resolveInitialSlide: (param) => (param ? Number(param) - 1 : 28),
    window: { location: { search: '?slide=1' } },
    URLSearchParams,
    deckLayout,
    withMeasuredHeights,
    documentForFit,
    fitZoomForBox,
    slideCamera,
    DECK_FRAME_OUTSET: 12,
    slideIframe: () => frame,
    keepDeckPresentation() {},
    isDeckWritingShape,
    fragmentState: new Map(),
    fragmentKeyForSlide() {},
    spatialDeckStripInView: () => null,
  }

  const compiled = ts.transpileModule([
    production('slideBoxes'),
    production('navigateToSlide'),
    production('previewBoxes'),
    production('noteRectSources'),
    production('onDeckExtent'),
    'globalThis.handleExtent = onDeckExtent',
  ].join('\n'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  runInNewContext(compiled, context)

  // 1) Reload with same 29 slides: first Reveal.on('ready') event has NO contentHeight (unmeasured 1000px),
  //    second event 150ms later has contentHeight = 1144.
  const slides29Unmeasured = makeSlides(29)
  context.handleExtent({
    source: frame.contentWindow,
    data: { type: 'tlda-deck-extent', shapeId: 'shape:deck', width, height, slides: slides29Unmeasured },
  })
  assert.equal(cameraMoves.length, 0, 'unmeasured ready extent must not bounce camera from y=12 to y=84')
  assert.equal(context.reportedRectsRef.current[28].height, 1144, 'measured rect height is preserved across unmeasured ready extent')

  context.handleExtent({
    source: frame.contentWindow,
    data: { type: 'tlda-deck-extent', shapeId: 'shape:deck', width, height, slides: slides29Measured },
  })
  assert.equal(cameraMoves.length, 0, 'matching measured extent keeps camera steady at y=12 without refit bounce')

  // 2) Live rebuild adds a 30th slide (29 -> 30) while presenter has panned to y = 2133.61 (peeking at HUD)
  //    and URL still contains ?slide=1 from initial tab open.
  camera = { x: -42449.31, y: 2133.61, z: 0.98691198 }
  const slides30Unmeasured = makeSlides(30)
  const slides30Measured = makeSlides(30, 28, 1144)

  context.handleExtent({
    source: frame.contentWindow,
    data: { type: 'tlda-deck-extent', shapeId: 'shape:deck', width, height, slides: slides30Unmeasured },
  })
  context.handleExtent({
    source: frame.contentWindow,
    data: { type: 'tlda-deck-extent', shapeId: 'shape:deck', width, height, slides: slides30Measured },
  })

  assert.equal(currentSlide, 28, 'growing from 29 to 30 slides after landing must not re-resolve stale ?slide=1')
  assert.equal(context.landingResolvedRef.current.total, 30)
  assert.equal(context.landingResolvedRef.current.rects, true)
  assert.equal(cameraMoves.length, 0, 'user-panned camera (y=2133.61) must not be yanked back to y=12 on 29->30 reload')

  // 3) Even when sitting at lastNavTargetRef (or when lastNavTargetRef is null, e.g. embedded/restored session),
  //    slide updates (height changes or slide additions/removals after landing) must NEVER move the canvas camera.
  camera = { ...navCamera }
  context.lastNavTargetRef.current = { ...navCamera }
  const slides30Taller = makeSlides(30, 28, 1320)
  context.handleExtent({
    source: frame.contentWindow,
    data: { type: 'tlda-deck-extent', shapeId: 'shape:deck', width, height, slides: slides30Taller },
  })
  assert.equal(cameraMoves.length, 0, 'slide height update after landing must not move the camera even at lastNavTargetRef')
  assert.equal(context.lastFitHeightsRef.current[28], 1320, 'updated slide height is recorded for future explicit navigation')

  // 4) When lastNavTargetRef is null (embedded or session camera restored), even initialLandingPending must not move camera.
  context.landingResolvedRef.current = { total: 30, rects: false }
  context.lastNavTargetRef.current = null
  camera = { x: -42449.31, y: 2133.61, z: 0.98691198 }
  context.handleExtent({
    source: frame.contentWindow,
    data: { type: 'tlda-deck-extent', shapeId: 'shape:deck', width, height, slides: slides30Taller },
  })
  assert.equal(cameraMoves.length, 0, 'null lastNavTargetRef must never be treated as unmoved navigator camera')
})

test('Bug 3: horizontal deck y-pans do not count as deliberate HUD reposition, while vertical paper x-pans still do', () => {
  const hudSource = readFileSync(new URL('../src/overlays/FleetHUD.tsx', import.meta.url), 'utf8')
  const start = hudSource.indexOf('const isDeliberateReposition =')
  const end = hudSource.indexOf('const initialCamera = mainEditor.getCamera()', start)
  assert.ok(start >= 0 && end > start, 'isDeliberateReposition exists in FleetHUD.tsx')

  const snippet = ts.transpileModule(
    `${hudSource.slice(start, end)}\nglobalThis.isDeliberateReposition = isDeliberateReposition;`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText
  const ctx = { crossAxis: axis => (axis === 'x' ? 'y' : 'x') }
  runInNewContext(snippet, ctx)

  // Horizontal deck (flowAxis === 'x'):
  // 1) 3-finger vertical peek at top margin (cam.y: 12 -> 2133.61 -> 12)
  assert.equal(
    ctx.isDeliberateReposition({ x: -42415, y: 2133.61 }, { x: -42415, y: 12 }, 'x'),
    false,
    'peeking into the top margin above a horizontal deck must not persist an on-slide HUD anchor',
  )
  // 2) Stepping from a grown slide (y = 12) to a centered slide (y = 84)
  assert.equal(
    ctx.isDeliberateReposition({ x: -40925, y: 84 }, { x: -42415, y: 12 }, 'x'),
    false,
    'stepping between grown (y=12) and centered (y=84) slides must not mark the HUD as user-repositioned',
  )

  // Vertical paper / writing strip (flowAxis === 'y'):
  // Panning across flow (x) still repositions the side margin; panning along flow (y) does not.
  assert.equal(
    ctx.isDeliberateReposition({ x: 180, y: -500 }, { x: 100, y: -500 }, 'y'),
    true,
    'side-margin x pan on vertical paper remains a deliberate reposition',
  )
  assert.equal(
    ctx.isDeliberateReposition({ x: 100, y: -900 }, { x: 100, y: -500 }, 'y'),
    false,
    'scrolling along vertical paper does not reposition the HUD',
  )

  // Verify updateFromCamera does not re-derive hudAnchorRef from defaultAnchorForBounds(fleetBounds)
  // on camera updates (so adding/removing/resizing canvas shapes never shifts HUD panels on screen).
  const updateStart = hudSource.indexOf('const updateFromCamera =')
  const updateEnd = hudSource.indexOf('const flushCamera =', updateStart)
  assert.ok(updateStart >= 0 && updateEnd > updateStart)
  const updateBody = hudSource.slice(updateStart, updateEnd)
  assert.equal(
    updateBody.includes('defaultAnchorForBounds('),
    false,
    'updateFromCamera must not re-derive HUD anchor from mutated fleetBounds/docBounds on camera updates',
  )

  // Verify panelMovedByUser marks userPannedRef.current = true and horizontal decks
  // never heal an off-screen top-margin HUD onto the slide when fleetBounds updates.
  const pointerUpStart = hudSource.indexOf('const handlePointerUp =')
  const pointerUpEnd = hudSource.indexOf('window.addEventListener(\'pointerup\', handlePointerUp', pointerUpStart)
  assert.ok(pointerUpStart >= 0 && pointerUpEnd > pointerUpStart)
  assert.match(hudSource.slice(pointerUpStart, pointerUpEnd), /hudAnchorPositionedRef\.current = true[\s\S]*userPannedRef\.current = true/)
  assert.match(hudSource, /!pinnedLost && hudAnchorPositionedRef\.current && boundsFlowAxis !== 'x'/)
  assert.match(hudSource, /!renderPinnedLost && hudAnchorPositionedRef\.current && renderFlowAxis !== 'x'/)

  const ruleSource = readFileSync(new URL('../src/overlays/fleet-hud-anchor-rule.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(ruleSource, /shouldTrackDeckTops/)
})
