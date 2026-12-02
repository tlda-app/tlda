import test from 'node:test'
import assert from 'node:assert/strict'
import { axisLockedDrag } from '../src/hooks/columnHandle.ts'

test('a column handle moves its column up or down, and sideways only on a strongly horizontal drag', () => {
  assert.deepEqual(axisLockedDrag(5, 40), { dx: 0, dy: 40 })
  assert.deepEqual(axisLockedDrag(100, 20), { dx: 100, dy: 20 })
  assert.deepEqual(axisLockedDrag(30, 10), { dx: 0, dy: 10 })
})
