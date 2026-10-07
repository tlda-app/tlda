import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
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
