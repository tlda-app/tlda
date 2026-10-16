import assert from 'node:assert/strict'
import test from 'node:test'
import { solutionOffsetForSavedMarking } from '../src/classroom/markingSnapshot'

const recorded = [
  { type: 'html-snapshot', x: 512, props: { label: 'Solution exr-one' } },
  { type: 'html-snapshot', x: 1234, props: { label: 'Test Student' } },
  { type: 'draw', x: 1330 },
]

test('a saved translated pair can recover its original solution offset without changing the recording', () => {
  const before = JSON.stringify(recorded)
  assert.equal(solutionOffsetForSavedMarking(1234, 496, recorded), -16)
  assert.equal(solutionOffsetForSavedMarking(496, 496, recorded), -16)
  assert.equal(JSON.stringify(recorded), before)
})

test('a deliberately moved sticky is not restored to the automatic position', () => {
  assert.equal(solutionOffsetForSavedMarking(1500, 496, recorded), null)
  assert.equal(solutionOffsetForSavedMarking(494.99, 496, recorded), null)
})

test('fractional page settling does not leave a returned pair over the native header', () => {
  assert.equal(solutionOffsetForSavedMarking(495.45, 496, recorded), -16)
})

test('incomplete or ambiguous snapshot pairs cannot supply a placement', () => {
  assert.equal(solutionOffsetForSavedMarking(1234, 496, recorded.slice(0, 1)), null)
  assert.equal(solutionOffsetForSavedMarking(1234, 496, [...recorded, recorded[0]]), null)
})
