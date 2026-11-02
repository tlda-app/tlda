import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { canvasClipWheelCamera, canvasClipWheelViewportHost } from '../src/canvas-clip-wheel.ts'
import { FLEET_HUD_OVERLAY_LAYER_ID, configureFleetHudOverlayLayer, createFleetHudWMCore, readFleetHudOverlayLayer } from '../src/wm/fleet-hud-layer.ts'
import { setCanvasClipSurfaceCamera, syncCanvasClipViewportCameraIfNeeded } from '../src/wm/canvas-clip-panel.ts'

test('document-view wheel targets stay inside their own viewport', () => {
  const dom = new JSDOM(`
    <div data-viewport-id="wm:fleet-hud">
      <section class="fleet-docview">
        <header><button id="header">Show time controls</button></header>
        <div class="fleet-docview-body" data-viewport-id="wm:fleet-docview:one">
          <div id="content">Document content</div>
        </div>
      </section>
    </div>
  `)
  const { document } = dom.window
  const docview = document.querySelector('.fleet-docview')
  const header = document.querySelector('#header')
  const content = document.querySelector('#content')
  assert.ok(docview && header && content)

  assert.equal(header.closest('[data-viewport-id]')?.getAttribute('data-viewport-id'), 'wm:fleet-hud')
  assert.equal(canvasClipWheelViewportHost(header, docview)?.dataset.viewportId, 'wm:fleet-docview:one')
  assert.equal(canvasClipWheelViewportHost(content, docview)?.dataset.viewportId, 'wm:fleet-docview:one')

  const noNestedViewport = new JSDOM(`
    <div data-viewport-id="wm:fleet-hud">
      <section class="fleet-docview"><header><button id="header">Header</button></header></section>
    </div>
  `).window.document
  const emptyDocview = noNestedViewport.querySelector('.fleet-docview')
  const emptyHeader = noNestedViewport.querySelector('#header')
  assert.ok(emptyDocview && emptyHeader)
  assert.equal(canvasClipWheelViewportHost(emptyHeader, emptyDocview), null)

  const panelSource = readFileSync(new URL('../src/CanvasClipPanel.tsx', import.meta.url), 'utf8')
  assert.match(panelSource, /canvasClipWheelViewportHost\(target, docview\)/)
})

test('equal desired camera repairs the exact retained bad HUD camera', () => {
  const wm = createFleetHudWMCore()
  configureFleetHudOverlayLayer(wm, {
    panOffset: 17999.650628125,
    cameraY: -718700,
    mainCamera: { x: 2458.650628125, y: -11557, z: 1 },
    baseCamera: { x: 1999.650628125, y: -11491, z: 1 },
    flowAxis: 'y',
  })

  const desired = readFleetHudOverlayLayer(wm).camera
  assert.deepEqual(desired, { x: 18458.650628125, y: -718700, z: 1 })

  const wheelCamera = canvasClipWheelCamera(desired, 0, 4, null, 1200, 834, { unboundedPan: true })
  assert.deepEqual(wheelCamera, { x: 18458.650628125, y: -718704, z: 1 })
  setCanvasClipSurfaceCamera({ wm, layerId: FLEET_HUD_OVERLAY_LAYER_ID }, wheelCamera)
  const retainedWrongCamera = readFleetHudOverlayLayer(wm).camera
  assert.deepEqual(retainedWrongCamera, { x: 36917.30125625, y: -718700, z: 1 })

  let actual = retainedWrongCamera
  let syncCalls = 0
  const sync = camera => {
    syncCalls += 1
    actual = { ...camera }
    return true
  }

  assert.equal(
    syncCanvasClipViewportCameraIfNeeded(desired, desired, () => actual, sync),
    true,
    'the viewport camera is registered and repaired',
  )
  assert.equal(syncCalls, 1, 'equal cached desired camera must not hide the corrupted actual camera')
  assert.deepEqual(actual, desired)

  assert.equal(syncCanvasClipViewportCameraIfNeeded(desired, desired, () => actual, sync), true)
  assert.equal(syncCalls, 1, 'a matching cached and actual camera should skip an unnecessary sync')
})

test('FleetHUD feeds the registered viewport camera into the production sync decision', () => {
  const source = readFileSync(new URL('../src/overlays/FleetHUD.tsx', import.meta.url), 'utf8')
  const start = source.indexOf('const syncViewportIfChanged =')
  assert.notEqual(start, -1)
  const syncBlock = source.slice(start, start + 650)
  assert.match(
    syncBlock,
    /syncCanvasClipViewportCameraIfNeeded\(\s*lastViewportCamera,\s*camera,\s*readViewportCamera,\s*nextCamera\s*=>/,
  )
  assert.match(syncBlock, /syncCanvasClipPanelViewportCamera\(viewportId, nextCamera\)/)
})

test('Writing panes stay in place through main-camera pan and zoom; margin layouts still track the document', () => {
  const wm = createFleetHudWMCore()
  for (const flowAxis of ['x', 'y']) {
    for (const mainCamera of [{ x: 0, y: 0, z: 1 }, { x: 1000, y: -5000, z: 0.4 }]) {
      configureFleetHudOverlayLayer(wm, {
        panOffset: 16016, cameraY: -79920, flowAxis, screenFixed: true,
        mainCamera, baseCamera: { x: 0, y: 0, z: 1 },
      })
      assert.deepEqual(readFleetHudOverlayLayer(wm).camera, { x: 16016, y: -79920, z: 1 })
    }
    configureFleetHudOverlayLayer(wm, {
      panOffset: 16016, cameraY: -79920, flowAxis,
      mainCamera: { x: 1000, y: -5000, z: 1 }, baseCamera: { x: 0, y: 0, z: 1 },
    })
    assert.notDeepEqual(readFleetHudOverlayLayer(wm).camera, { x: 16016, y: -79920, z: 1 },
      'positive control: existing margin layouts must ride the document on their cross axis')
  }
})
