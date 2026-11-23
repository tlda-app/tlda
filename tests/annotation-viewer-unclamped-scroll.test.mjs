import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { canvasClipPanCamera, canvasClipWheelCamera } from '../src/canvas-clip-wheel.ts'
import { createSoftAxisGains } from '../src/softAxisGains.ts'

const src = path => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const viewer = src('overlays/AnnotationViewer.tsx')
const panMode = src('hooks/usePanMode.ts')

// The window a reference hover opens on; scrolling must never stop at it.
const opening = { x: 0, y: 1300, w: 800, h: 1035 }
const panelWidth = 650, canvasHeight = 450

test('every hover viewer pans unbounded, for reference and Markdown hovers alike', () => {
  const viewerPanel = viewer.slice(viewer.indexOf('<CanvasClipPanel'), viewer.indexOf('/>', viewer.indexOf('<CanvasClipPanel')))
  assert.match(viewerPanel, /\n\s*unboundedPanning\n/, 'unboundedPanning is unconditional, not tied to useFullBounds')
  assert.doesNotMatch(viewerPanel, /unboundedPanning=|panBounds=/, 'no conditional or substitute clamp')
  assert.match(viewerPanel, /\n\s*softAxisLock\n/)
})

test('unbounded pan, wheel and wheel-zoom never stop at the opening window', () => {
  let camera = { x: 0, y: -opening.y, z: 1 }
  for (let i = 0; i < 100; i++) camera = canvasClipPanCamera(camera, 0, 100, opening, panelWidth, canvasHeight, { unboundedPan: true })
  assert.equal(0 - camera.y, opening.y + 10000, 'pointer pan travels the full 10000px')
  camera = { x: 0, y: -opening.y, z: 1 }
  for (let i = 0; i < 100; i++) camera = canvasClipWheelCamera(camera, 0, -100, opening, panelWidth, canvasHeight, { unboundedPan: true })
  assert.equal(0 - camera.y, opening.y - 10000, 'wheel travels 10000px above the window')
  const zoomed = canvasClipWheelCamera({ x: 5000, y: 5000, z: 1 }, 0, 50, opening, panelWidth, canvasHeight, { zoom: true, unboundedPan: true })
  assert.ok(zoomed.x > 2000 && zoomed.y > 2000, 'wheel-zoom does not snap the camera back into the window')
  // Counterfactual: without unboundedPan the same scroll stops at the window's edge.
  camera = { x: 0, y: -opening.y, z: 1 }
  for (let i = 0; i < 100; i++) camera = canvasClipPanCamera(camera, 0, 100, opening, panelWidth, canvasHeight)
  assert.equal(0 - camera.y, opening.y + opening.h - canvasHeight)
})

test('the hover reuses pan mode soft directional lock: on-axis free, off-axis damped, diagonal free', () => {
  assert.match(panMode, /const panAxis = createSoftAxisGains\(\)/, 'pan mode and the hover share one implementation')
  const lock = createSoftAxisGains()
  let last
  for (let i = 0; i < 10; i++) last = lock.gains(2, 40)
  assert.equal(last.gy, 1)
  assert.ok(last.gx < 0.05, `vertical scrolling damps sideways drift (gx=${last.gx})`)
  const diagonal = createSoftAxisGains()
  for (let i = 0; i < 10; i++) last = diagonal.gains(30, 30)
  assert.deepEqual(last, { gx: 1, gy: 1 })
})
