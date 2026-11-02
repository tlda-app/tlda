import assert from 'node:assert/strict'
import test from 'node:test'
import { planFleetLayoutShapes } from '../src/shapes/fleet-layout-plan.ts'
import { computeFleetBoundsFromShapes } from '../src/overlays/fleet-bounds.ts'
import { computeFleetHudDefaultAnchor, fleetHudNearMarginFarEdge } from '../src/overlays/fleet-hud-anchor.ts'

function layout(variant, flowAxis, dy, totalH = 600) {
  const dx = variant === 'both-margins' ? 0 : -16000
  return planFleetLayoutShapes({
    variant, myId: 'owner', myDevice: 'device',
    anchorX: (flowAxis === 'x' ? -1200 : -700) + dx,
    anchorY: (flowAxis === 'x' ? -35 - totalH : -1200) + dy,
    docMaxRight: 1400, docMaxBottom: 1000,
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

test('both margins share the 80000-unit owner lane, including the far source', () => {
  const shapes = layout('both-margins', 'x', 80000)
  const source = shapes.find(s => s.id === 'source-editor')
  assert.equal(source.y, 81035)
  const panels = shapes.map(shape => ({ bounds: box(shape), offset: shape.meta.fleetLayoutOffset }))
  assert.equal(fleetHudNearMarginFarEdge(panels, 0, 'y'), 79965)
  assert.equal(fleetHudNearMarginFarEdge(panels.map(p => ({ bounds: p.bounds })), 0, 'y'), undefined,
    'positive control: the unshifted detector must miss this near group')
  assert.equal(project(shapes, 'x').find(s => s.id === 'source-editor').y, 1085)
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

test('writing places only a document viewer left of a full-height source editor', () => {
  for (const flow of ['x', 'y']) {
    const shapes = layout('writing', flow, 80000)
    assert.deepEqual(shapes.map(shape => shape.type), ['fleet-docview', 'fleet-source-editor'])
    const [viewer, source] = shapes
    assert.ok(viewer.x + viewer.props.w < source.x)
    assert.equal(viewer.y, source.y)
    assert.equal(viewer.props.h, source.props.h)
    assert.equal(viewer.props.sources, '["document"]')
    assert.ok(viewer.props.w + source.props.w + 12 <= 1200)
    assert.deepEqual(project(shapes, flow), project(layout('writing', flow, 0), flow), 'owner lane does not change screen placement')
  }
})
