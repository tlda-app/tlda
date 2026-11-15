import assert from 'node:assert/strict'
import test from 'node:test'
import { isTwoMarginLayoutShape, planFleetLayoutShapes } from '../src/shapes/fleet-layout-plan.ts'
import { computeFleetBoundsFromShapes } from '../src/overlays/fleet-bounds.ts'
import { computeFleetHudDefaultAnchor, fleetHudNearMarginFarEdge, translateFleetHudAnchorForDocumentWrap } from '../src/overlays/fleet-hud-anchor.ts'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { configureFleetHudOverlayLayer, createFleetHudWMCore, readFleetHudOverlayLayer } from '../src/wm/fleet-hud-layer.ts'

function layout(variant, flowAxis, dy, totalH = 600) {
  const dx = variant === 'both-margins' || variant === 'writing' ? 0 : -16000
  return planFleetLayoutShapes({
    variant, myId: 'owner', myDevice: 'device',
    anchorX: (flowAxis === 'x' ? -1200 : -700) + dx,
    anchorY: (flowAxis === 'x' ? -35 - totalH : -1200) + dy,
    docMaxRight: 1400,
    flowAxis, dx, dy, gap: 12, marginGap: 35,
    leftW: 200, columnW: 300, innerColumnW: 250,
    totalH, agentsH: 220, searchH: totalH - 232,
    rightChatH: totalH * 0.75, docviewH: totalH * 0.25 - 12,
    viewport: { w: 1200, h: totalH + 200 },
    makeSlotId: slot => slot, filters: [[], [], [], []],
  }).shapes
}

const box = shape => ({ x: shape.x, y: shape.y, w: shape.props.w, h: shape.props.h })
function project(shapes, flowAxis) {
  const { bounds } = computeFleetBoundsFromShapes(shapes, id => box(shapes.find(s => s.id === id)))
  const nearMarginFarEdge = fleetHudNearMarginFarEdge(shapes.map(shape => ({
    bounds: box(shape), offset: shape.meta.fleetLayoutOffset,
  })), 0, flowAxis === 'x' ? 'y' : 'x')
  const anchor = computeFleetHudDefaultAnchor({
    bounds, nearMarginFarEdge, docNearScreen: 50, flowAxis, screenPad: 24, marginGap: 35,
  })
  return shapes.map(shape => ({
    id: shape.id, x: shape.x + anchor.panOffset, y: shape.y + anchor.cameraY,
    w: shape.props.w, h: shape.props.h,
  }))
}

test('all horizontal panels stay above the deck in the same owner lane', () => {
  const shapes = layout('both-margins', 'x', 80000)
  const source = shapes.find(s => s.id === 'source-editor')
  const library = shapes.find(s => s.id === 'deck-library')
  assert.equal(source.y, 79365)
  assert.ok(library, 'both-margins places deck-library below source-editor')
  assert.equal(library.x, source.x)
  assert.ok(shapes.every(shape => shape.y + shape.props.h <= 79965))
  const otherRight = Math.max(...shapes.filter(shape => shape !== source && shape !== library).map(shape => shape.x + shape.props.w))
  assert.equal(source.x - otherRight, 35)
  const panels = shapes.map(shape => ({ bounds: box(shape), offset: shape.meta.fleetLayoutOffset }))
  assert.equal(fleetHudNearMarginFarEdge(panels, 0, 'y'), 79965)
  assert.equal(fleetHudNearMarginFarEdge(panels.map(p => ({ bounds: p.bounds })), 0, 'y'), undefined,
    'positive control: the unshifted detector must miss this near group')
  assert.equal(project(shapes, 'x').find(s => s.id === 'source-editor').y, -585)
})

test('repeated layout selections and viewport sizes retain lane-independent screen geometry', () => {
  for (let repeat = 0; repeat < 3; repeat++) {
    for (const flow of ['x', 'y']) {
      for (const variant of ['both-margins', 'big-chat', '3-col', 'two-chat', '2x2', 'single-chat']) {
        for (const height of [600, 440, 800, 600]) {
          const baseline = project(layout(variant, flow, 0, height), flow)
          for (const lane of [20000, 80000, 120000]) {
            assert.deepEqual(project(layout(variant, flow, lane, height), flow), baseline,
              `${variant}, flow ${flow}, height ${height}, lane ${lane}`)
          }
        }
      }
    }
  }
})

test('big-chat source remains intentionally above the deck without clamping', () => {
  const projected = project(layout('big-chat', 'x', 80000), 'x')
  const source = projected.find(s => s.id === 'source-editor')
  assert.equal(source.y, -279)
  assert.equal(source.y + source.h, 15)
  assert.ok(projected.every(shape => shape.y + shape.h <= 15))
})

test('Writing is the existing two-margin layout with DocView, source, and deck-library retained', () => {
  for (const flow of ['x', 'y']) {
    const shapes = layout('writing', flow, 80000)
    const ordinary = layout('both-margins', flow, 80000)
      .filter(shape => shape.type === 'fleet-docview' || shape.type === 'fleet-source-editor' || shape.type === 'fleet-deck-library')
    assert.deepEqual(shapes, ordinary, 'retain the ordinary shape props, sizing, placement and metadata')
    assert.deepEqual(project(shapes, flow), project(layout('writing', flow, 0), flow), 'owner lane does not change screen placement')
  }
})

test('the HUD stays fixed along deck flow and moves across it', () => {
  // Camera scale retained from the RVS native failure. The input corresponds
  // to its 160-screen-pixel wheel; use production WM transforms, not a second
  // implementation of camera arithmetic.
  const baseCamera = { x: 0, y: 0, z: 0.7882797731568998 }
  const displacement = flowAxis => {
    const wm = createFleetHudWMCore()
    const input = { flowAxis, panOffset: 100, cameraY: 80, baseCamera, mainCamera: baseCamera }
    configureFleetHudOverlayLayer(wm, input)
    const before = readFleetHudOverlayLayer(wm).camera
    configureFleetHudOverlayLayer(wm, { ...input, mainCamera: { ...baseCamera, x: -160 / baseCamera.z } })
    const after = readFleetHudOverlayLayer(wm).camera
    return { x: after.x - before.x, y: after.y - before.y }
  }
  assert.deepEqual(displacement('x'), { x: 0, y: 0 }, 'horizontal navigation does not drag the HUD')
  assert.deepEqual(displacement('y'), { x: -160, y: 0 }, 'vertical layouts ride horizontal panning')
})

test('retained layouts do not opt into the new shared plan on reload', () => {
  assert.equal(isTwoMarginLayoutShape({ meta: {} }), false)
  assert.equal(isTwoMarginLayoutShape({ meta: { fleetLayout: 'writing' } }), false)
  for (const variant of ['both-margins', 'writing']) {
    assert.ok(layout(variant, 'y', 0).every(isTwoMarginLayoutShape))
  }
})

test('turning side margins above and below the deck preserves gaps, sizes and the reverse turn', () => {
  const module = { exports: {} }
  const code = ts.transpileModule(readFileSync(new URL('../src/shapes/fleet-layout-wrap.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText
  runInNewContext(code, { module, exports: module.exports, require: () => ({ isMyFleetShape: () => true }) })
  const { turnFleetPanel } = module.exports
  const vertical = { x: 500, y: 100, w: 400, h: 600 }
  const horizontal = { x: 100, y: 200, w: 900, h: 450 }
  const panels = [
    { x: 265, y: 150, w: 200, h: 300 },
    { x: 935, y: 120, w: 250, h: 500 },
  ]
  for (const [i, panel] of panels.entries()) {
    const turned = { ...panel, ...turnFleetPanel(panel, vertical, horizontal, 'y') }
    assert.equal(i === 0 ? horizontal.y - turned.y - turned.h : turned.y - horizontal.y - horizontal.h, 35)
    const back = turnFleetPanel(turned, horizontal, vertical, 'x')
    assert.equal(back.x, panel.x)
    assert.equal(back.y, panel.y)
  }
})

test('Preview/Writing wrap preserves deliberate offsets at both document edges and round-trips', () => {
  // Load the production wrap rule without its browser identity dependency.
  // This checks coordinate composition with the real HUD anchor; browser
  // identity admission remains in the wrapper and is not certified here.
  const module = { exports: {} }
  const code = ts.transpileModule(readFileSync(new URL('../src/shapes/fleet-layout-wrap.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText
  runInNewContext(code, { module, exports: module.exports, require: () => ({ isMyFleetShape: () => true }) })
  const { planFleetLayoutWrap } = module.exports
  const writing = { x: -3870, y: 0, w: 1290 * 0.3986615678776291, h: 0 }
  const preview = { x: 23220, y: 0, w: 1290 * 0.7882797731568998, h: 0 }
  let panels = [
    { id: 'docview', x: writing.x - 35 - 467, y: -752, w: 467 },
    { id: 'source', x: writing.x + writing.w + 35, y: -1200, w: 701 },
  ]
  const original = panels.map(p => ({ ...p }))
  let anchor = { panOffset: 4300, cameraY: 1300 }
  const originalAnchor = { ...anchor }
  let source = writing
  let screenNear = 510
  const epsilon = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} differs from ${b}`)
  const offsets = (frame, edge) => [
    panels[0].x + panels[0].w + anchor.panOffset - edge,
    panels[1].x + anchor.panOffset - (edge + frame.w),
  ]
  const originalOffsets = offsets(source, screenNear)
  for (const [target, nextNear] of [[preview, 249], [writing, 510]]) {
    const plan = planFleetLayoutWrap({ panels, source, target })
    const screenDx = nextNear - screenNear
    const withoutFit = translateFleetHudAnchorForDocumentWrap({ flowAxis: 'y', baseAnchor: anchor, dx: plan.dx, dy: 0 })
    const nextAnchor = translateFleetHudAnchorForDocumentWrap({ flowAxis: 'y', baseAnchor: anchor, dx: plan.dx, dy: 0, screenDx })
    assert.notEqual(withoutFit.panOffset, nextAnchor.panOffset, 'counterfactual: translation alone loses the new screen fit')
    panels = panels.map(p => ({ ...p, ...plan.moves.find(move => move.id === p.id) }))
    anchor = nextAnchor
    offsets(target, nextNear).forEach((value, i) => epsilon(value, originalOffsets[i]))
    source = target
    screenNear = nextNear
  }
  panels.forEach((panel, i) => { epsilon(panel.x, original[i].x); epsilon(panel.y, original[i].y) })
  epsilon(anchor.panOffset, originalAnchor.panOffset)
  epsilon(anchor.cameraY, originalAnchor.cameraY)
})

test('Both margins keeps stacked panels together when the deck changes direction', () => {
  const module = { exports: {} }
  const code = ts.transpileModule(readFileSync(new URL('../src/shapes/fleet-layout-wrap.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText
  runInNewContext(code, { module, exports: module.exports, require: () => ({ isMyFleetShape: () => true }) })
  const { turnFleetPanel, turnFleetPanels } = module.exports
  // Browser-measured rectangles from the six-panel layout that scattered.
  const horizontal = { x: 561, y: 138, w: 1290, h: 1046 }
  const vertical = { x: 799, y: 8, w: 813, h: 659 }
  const panels = [
    { id: 'inbox', x: 100, y: -809, w: 476, h: 893 },
    { id: 'agents', x: 586, y: -809, w: 476, h: 339 },
    { id: 'search', x: 586, y: -460, w: 476, h: 544 },
    { id: 'chat', x: 1072, y: -809, w: 951, h: 670 },
    { id: 'docview', x: 1072, y: -129, w: 951, h: 213 },
    { id: 'source', x: 2077, y: -809, w: 1427, h: 893 },
  ].map(panel => ({ ...panel, sourceEditor: panel.id === 'source' }))
  const turned = turnFleetPanels(panels, horizontal, vertical, 'x')
    .map(point => ({ ...panels.find(panel => panel.id === point.id), ...point }))
  const near = turned.filter(panel => panel.id !== 'source')
  for (const panel of near) {
    const original = panels.find(candidate => candidate.id === panel.id)
    assert.equal(panel.x - near[0].x, original.x - panels[0].x)
    assert.equal(panel.y - near[0].y, original.y - panels[0].y)
  }
  assert.equal(vertical.x - Math.max(...near.map(panel => panel.x + panel.w)), 54)
  const far = turned.find(panel => panel.id === 'source')
  assert.equal(far.x - vertical.x - vertical.w, 54)
  const back = turnFleetPanels(turned, vertical, horizontal, 'y')
  for (const original of panels) {
    const restored = back.find(panel => panel.id === original.id)
    assert.equal(restored.x, original.x)
    assert.equal(restored.y, original.y)
  }
  // The former per-panel turn broke this shared column before any HUD reset.
  const oldAgents = turnFleetPanel(panels[1], horizontal, vertical, 'x')
  const oldSearch = turnFleetPanel(panels[2], horizontal, vertical, 'x')
  assert.notEqual(oldAgents.x, oldSearch.x)
  // Writing retains only the short DocView and full-height source editor.
  // Their unequal heights must neither overlap nor lose their bottom alignment.
  const writing = panels.filter(panel => ['docview', 'source'].includes(panel.id))
  const writingVertical = turnFleetPanels(writing, horizontal, vertical, 'x')
    .map(point => ({ ...writing.find(panel => panel.id === point.id), ...point }))
  const writingBack = turnFleetPanels(writingVertical, vertical, horizontal, 'y')
  for (const original of writing) {
    const restored = writingBack.find(panel => panel.id === original.id)
    assert.equal(restored.x, original.x)
    assert.equal(restored.y, original.y)
  }
  const retained = panels.map(panel => panel.sourceEditor ? { ...panel, x: 586, y: 1238 } : panel)
  const corrected = turnFleetPanels(retained, horizontal, vertical, 'x')
    .map(point => ({ ...retained.find(panel => panel.id === point.id), ...point }))
  const above = turnFleetPanels(corrected, vertical, horizontal, 'y')
  assert.ok(above.every(point => point.y + panels.find(panel => panel.id === point.id).h <= horizontal.y - 54))
})
