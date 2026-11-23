import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const helper = readFileSync(new URL('../src/canvas-clip-wheel.ts', import.meta.url), 'utf8')
const panel = readFileSync(new URL('../src/CanvasClipPanel.tsx', import.meta.url), 'utf8')

test('PIP pan physics uses the main canvas camera options', () => {
  assert.match(
    helper,
    /const panSpeed = options\.cameraOptions\?\.panSpeed \?\? 1/,
    'PIP pan must read the same panSpeed option as the main canvas',
  )
  assert.match(
    helper,
    /x: camera\.x - \(deltaX \* panSpeed\) \/ z/,
    'PIP pan must apply the same speed-scaled camera delta on x',
  )
  assert.match(
    helper,
    /y: camera\.y - \(deltaY \* panSpeed\) \/ z/,
    'PIP pan must apply the same speed-scaled camera delta on y',
  )
})

test('PIP zoom physics uses the main canvas zoom curve and limits', () => {
  assert.match(
    helper,
    /const zoomSpeed = options\.cameraOptions\?\.zoomSpeed \?\? 1/,
    'PIP zoom must read the same zoomSpeed option as the main canvas',
  )
  assert.match(
    helper,
    /const minZoom = zoomSteps\?\.\[0\] \?\? 0\.05[\s\S]*const maxZoom = zoomSteps\?\.\[zoomSteps\.length - 1\] \?\? 8/,
    'PIP zoom must use the same zoomSteps limits as the main canvas',
  )
  assert.match(
    helper,
    /z - \(cappedDelta \/ 100\) \* zoomSpeed \* z/,
    'PIP wheel zoom must use the main canvas linear wheel zoom formula',
  )
})

test('PIPs share camera physics for pan input while letting drawing input through', () => {
  assert.match(
    panel,
    /const panInteractionEnabled = panInteraction \?\? readOnly/,
    'explicit pan interaction must override the read-only default',
  )
  assert.match(
    panel,
    /const readOnlyCameraInteraction = panInteractionEnabled && \(interactionMode === 'preview' \|\| interactionMode === 'pinned'\)/,
    'pinned PIPs must not be left behind the read-only capture overlay',
  )
  assert.match(
    panel,
    /if \(e\.pointerType === 'touch'\) return true[\s\S]*if \(e\.pointerType === 'pen'\) return false[\s\S]*if \(e\.pointerType !== 'mouse' \|\| e\.button !== 0\) return false[\s\S]*if \(document\.body\.classList\.contains\('tlda-pan-mode'\)\) return true[\s\S]*const tool = mainEditor\.getCurrentToolId\(\)[\s\S]*return tool === 'select' \|\| tool === 'hand'/,
    'touch and primary mouse pan gestures share the handler; pen and mouse drawing gestures reach the canvas',
  )
  assert.match(
    panel,
    /canvasClipPanCamera\(base, -soft\.dx, -soft\.dy, bounds, panelWidth, canvasHeight, \{[\s\S]*cameraOptions/,
    'PIP pointer pan must go through the shared camera helper',
  )
  assert.match(
    panel,
    /canvasClipWheelCamera\(base, soft\.dx, soft\.dy, bounds, panelWidth, canvasHeight, \{[\s\S]*cameraOptions/,
    'PIP wheel pan and zoom must go through the shared camera helper',
  )
})
