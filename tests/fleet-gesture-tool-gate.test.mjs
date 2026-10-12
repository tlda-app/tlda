import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { twoFingerShapeGestureSuppressed } from '../src/overlays/fleet-gesture-tool-gate.ts'

test('with the draw tool the docview takes no two-finger move or resize; other shapes and tools do', () => {
  assert.equal(twoFingerShapeGestureSuppressed('fleet-docview', 'draw'), true)
  assert.equal(twoFingerShapeGestureSuppressed('fleet-docview', 'select'), false)
  assert.equal(twoFingerShapeGestureSuppressed('fleet-chat', 'draw'), false)
})

test('the two-finger shape gesture consults the gate before it starts', () => {
  const source = readFileSync(new URL('../src/overlays/useFleetGestures.ts', import.meta.url), 'utf8')
  assert.match(source, /twoFingerShapeGestureSuppressed\(shape\.type as string, main\.getCurrentToolId\(\)\)/)
})
