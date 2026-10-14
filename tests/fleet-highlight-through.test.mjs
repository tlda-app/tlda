import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { twoFingerShapeGestureSuppressed } from '../src/overlays/fleet-gesture-tool-gate.ts'

test('docview two-finger gesture is suppressed for highlight as well as draw', () => {
  assert.equal(twoFingerShapeGestureSuppressed('fleet-docview', 'highlight'), true)
  assert.equal(twoFingerShapeGestureSuppressed('fleet-docview', 'draw'), true)
  assert.equal(twoFingerShapeGestureSuppressed('fleet-docview', 'select'), false)
  assert.equal(twoFingerShapeGestureSuppressed('fleet-chat', 'highlight'), false)
})

test('fleet-docview routes highlight and pen into its own viewport', () => {
  const source = readFileSync(new URL('../src/shapes/FleetDocViewShape.tsx', import.meta.url), 'utf8')
  // The stroke tools must be recognised…
  assert.match(
    source,
    /docview-pen-active[\s\S]{0,200}highlight/,
    'FleetDocView must recognise the highlight tool as a stroke tool',
  )
  // …but the panel must stay hit-testable so the stroke reaches the panel's
  // viewport. Making it transparent (fleet-pen-mode) puts the stroke in the
  // outer viewport, where the HUD never draws it.
  assert.doesNotMatch(source, /fleet-docview fleet-shape\$\{[^}]*fleet-pen-mode/, 'FleetDocView must not become transparent to stroke tools')
  assert.match(source, /strokeActiveRef\.current\) return/, 'FleetDocView must not mark stroke pointerdowns handled')
})

test('chat planning marks quote the markdown behind the words', () => {
  const source = readFileSync(new URL('../src/fleet/chat-marks-dom.ts', import.meta.url), 'utf8')
  assert.match(source, /sourceSpanForRange\(body, source, range\)/, 'markChatSelection must map the selection to markdown source like a yank')
  assert.match(source, /drawBySpan/, 'planning marks must draw where their source renders')
})

test('chat highlight drag can select words even when the panel is selected', () => {
  const source = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  // The log pointerdown handler must not return early on selected before
  // giving a highlight drag on message text its handled-event path.
  const handlerStart = source.indexOf('function onPointerDown(e: PointerEvent) {', source.indexOf('--- Chat log drag'))
  assert.ok(handlerStart >= 0, 'chat log pointerdown handler must exist')
  const handler = source.slice(handlerStart, handlerStart + 2500)
  assert.match(handler, /highlight/, 'chat pointerdown must consider the highlight tool before the selected-shape early return')
  assert.match(handler, /markEventAsHandled/, 'chat pointerdown must keep the handled-event path for text selection')
})
