import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  SOURCE_CAMERA_SETTLE_MS,
  createSourceCameraTrackScheduler,
  editorWheelLineDelta,
  htmlShapeForSourceFile,
  shouldScrollEditorForAnchor,
} from '../src/sourceCursorTracking.ts'

// qmd/markdown editor–canvas scroll coupling.
//
// Skip's complaint: the TeX editor tracks the canvas (what you see matches
// your cursor) while the qmd/markdown CodeMirror editor is completely
// decoupled from it. The reference behavior lives in
// src/shapes/FleetSourceEditorShape.tsx: the canvas viewport resolves to a
// tracked source anchor and the editor scrolls to it, and wheeling over the
// editor moves the canvas camera to the matching source line.
//
// The decoupled status quo this pins: every follow-through in that shape is
// synctex-gated, so an `html-page` anchor (the only kind a qmd/markdown
// document produces) updates `trackedAnchor` and then nothing follows it —
// the editor never scrolls to it and the wheel handler has no html centering
// to call. These tests assert the coupled behavior: anchored html-page
// anchors drive the editor exactly like anchored synctex ones, and the
// wheel-delta math is shared rather than re-derived per pipeline.

test('synctex anchors keep scrolling the editor (TeX path unchanged)', () => {
  assert.equal(
    shouldScrollEditorForAnchor({ file: 'main.tex', line: 42, source: 'synctex', anchored: true }),
    true,
  )
  assert.equal(
    shouldScrollEditorForAnchor({ file: 'main.tex', line: null, source: 'synctex', anchored: false }),
    false,
  )
})

test('anchored html-page anchors scroll the editor like synctex ones', () => {
  assert.equal(
    shouldScrollEditorForAnchor({ file: 'chapter.qmd', line: 819, source: 'html-page', anchored: true }),
    true,
  )
  assert.equal(
    shouldScrollEditorForAnchor({ file: 'main.md', line: 29, source: 'html-page', anchored: true }),
    true,
  )
})

test('unanchored html-page anchors never scroll the editor', () => {
  assert.equal(
    shouldScrollEditorForAnchor({ file: 'chapter.qmd', line: null, source: 'html-page', anchored: false }),
    false,
  )
  assert.equal(
    shouldScrollEditorForAnchor({ file: 'chapter.qmd', line: 12, source: 'html-page', anchored: false }),
    false,
  )
})

test('editor wheel delta converts to whole source lines, same as the TeX path', () => {
  assert.equal(editorWheelLineDelta(0), 0)
  assert.equal(editorWheelLineDelta(36), 2)
  assert.equal(editorWheelLineDelta(-36), -2)
  // A sub-line nudge still moves one line in its direction — matches the
  // `|| (deltaY > 0 ? 1 : ...)` fallback in the shape's wheel handler.
  assert.equal(editorWheelLineDelta(5), 1)
  assert.equal(editorWheelLineDelta(-5), -1)
})

test('html wheel target resolves to the shape showing that source file', () => {
  const shapes = [
    { id: 'shape:a', type: 'svg-page', props: { pageIndex: 0 } },
    { id: 'shape:b', type: 'html-page', props: { source: 'other.qmd' } },
    { id: 'shape:c', type: 'html-page', props: { source: './chapter.qmd' } },
  ]
  assert.equal(htmlShapeForSourceFile(shapes, 'chapter.qmd')?.id, 'shape:c')
  assert.equal(htmlShapeForSourceFile(shapes, 'missing.qmd'), null)
  assert.equal(htmlShapeForSourceFile([], 'chapter.qmd'), null)
})

test('the source editor shape follows html-page anchors, not just synctex', () => {
  const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
  assert.match(
    source,
    /shouldScrollEditorForAnchor/,
    'the editor scroll follow-through must be gated on the pipeline-neutral anchor check',
  )
  assert.match(
    source,
    /htmlSourceLineCanvasPosition/,
    'the wheel handler must be able to center the canvas from an html source line',
  )
})

test('source camera track scheduler skips non-camera store churn and coalesces 60fps camera pans', () => {
  let cameraKey = '0:0:1'
  let appMove = false
  let seen = null
  let trackCount = 0
  const timers = new Map()
  let nextTimerId = 1

  const scheduler = createSourceCameraTrackScheduler({
    getCameraKey: () => cameraKey,
    isAppCameraMove: () => appMove,
    getSeenParts: () => seen,
    noteAppCameraMove: (nextCam, fragments) => {
      seen = { camera: nextCam, fragments }
    },
    runTrack: () => {
      trackCount++
      seen = { camera: cameraKey, fragments: '[]' }
    },
    setTimer: (fn, ms) => {
      const id = nextTimerId++
      timers.set(id, { fn, ms })
      return id
    },
    clearTimer: (id) => {
      timers.delete(id)
    },
  })

  // Initial store notification when seen is null runs track immediately.
  scheduler.onStoreChange()
  assert.equal(trackCount, 1)
  assert.deepEqual(seen, { camera: '0:0:1', fragments: '[]' })

  // Non-camera store mutations (e.g. pointermove on canvas) do zero track work.
  scheduler.onStoreChange()
  scheduler.onStoreChange()
  assert.equal(trackCount, 1)
  assert.equal(timers.size, 0)

  // App-made camera moves update seen.camera in place without running track().
  cameraKey = '0:-100:1'
  appMove = true
  scheduler.onStoreChange()
  assert.equal(trackCount, 1)
  assert.equal(seen.camera, '0:-100:1')
  appMove = false

  // 60fps user camera pan frames coalesce into a single 120ms trailing timer.
  for (let frame = 1; frame <= 10; frame++) {
    cameraKey = `0:${-100 - frame * 10}:1`
    scheduler.onStoreChange()
    // Interval ticks during active pan defer to the settle timer.
    scheduler.onInterval()
  }
  assert.equal(trackCount, 1, 'no synchronous track() calls during active camera pan')
  assert.equal(timers.size, 1, 'only one trailing settle timer is armed')
  const [armedId, armed] = [...timers.entries()][0]
  assert.equal(armed.ms, SOURCE_CAMERA_SETTLE_MS)

  // Once the camera settles, the timer fires track() once at the final position.
  timers.delete(armedId)
  armed.fn()
  assert.equal(trackCount, 2)
  assert.equal(seen.camera, '0:-200:1')

  // After settling, interval ticks run track() normally for fragment changes.
  scheduler.onInterval()
  assert.equal(trackCount, 3)

  // dispose() cancels any pending settle timer.
  cameraKey = '0:-300:1'
  scheduler.onStoreChange()
  assert.equal(timers.size, 1)
  scheduler.dispose()
  assert.equal(timers.size, 0)
})
