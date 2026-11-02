import assert from 'node:assert/strict'
import test from 'node:test'
import { markingSolutionSnapshot, solutionOffsetForSavedMarking } from '../src/classroom/markingSnapshot'

const recorded = [
  { type: 'html-snapshot', x: 512, props: { label: 'Solution exr-one' } },
  { type: 'html-snapshot', x: 1234, props: { label: 'Test Student' } },
  { type: 'draw', x: 1330 },
]

test('a saved translated pair can recover its original solution offset without changing the recording', () => {
  const before = JSON.stringify(recorded)
  assert.equal(solutionOffsetForSavedMarking(1234, 496, recorded, 'exr-one'), -16)
  assert.equal(solutionOffsetForSavedMarking(496, 496, recorded, 'exr-one'), -16)
  assert.equal(JSON.stringify(recorded), before)
})

test('a deliberately moved sticky is not restored to the automatic position', () => {
  assert.equal(solutionOffsetForSavedMarking(1500, 496, recorded, 'exr-one'), null)
  assert.equal(solutionOffsetForSavedMarking(494.99, 496, recorded, 'exr-one'), null)
})

test('fractional page settling does not leave a returned pair over the native header', () => {
  assert.equal(solutionOffsetForSavedMarking(495.45, 496, recorded, 'exr-one'), -16)
})

test('incomplete or ambiguous snapshot pairs cannot supply a placement', () => {
  assert.equal(solutionOffsetForSavedMarking(1234, 496, recorded.slice(0, 1), 'exr-one'), null)
  assert.equal(solutionOffsetForSavedMarking(1234, 496, [...recorded, recorded[0]], 'exr-one'), null)
})

test('a student name beginning with Solution remains an answer, while the known exercise supplies the solution identity', () => {
  const answer = { ...recorded[1], props: { label: 'Solution entry student' } }
  assert.equal(markingSolutionSnapshot([recorded[0], answer], 'exr-one'), recorded[0])
  assert.equal(markingSolutionSnapshot([recorded[0], answer], 'exr-other'), null)
  assert.equal(solutionOffsetForSavedMarking(1234, 496, [recorded[0], answer, recorded[2]], 'exr-one'), -16)
})

test('a student name equal to the generated solution label hides neither copy and leaves saved placement unchanged', () => {
  const answer = { ...recorded[1], props: { label: 'Solution exr-one' } }
  const pair = [recorded[0], answer, recorded[2]]
  const before = JSON.stringify(pair)
  assert.equal(markingSolutionSnapshot(pair, 'exr-one'), null)
  assert.equal(solutionOffsetForSavedMarking(1234, 496, pair, 'exr-one'), null)
  assert.equal(JSON.stringify(pair), before)
})

test('a private page carrying only the answer never identifies it as a solution, even when its name matches', () => {
  const answer = { ...recorded[1], props: { label: 'Solution exr-one' } }
  const records = [answer, recorded[2]]
  const before = JSON.stringify(records)
  assert.equal(markingSolutionSnapshot(records, 'exr-one'), null)
  assert.equal(solutionOffsetForSavedMarking(1234, 496, records, 'exr-one'), null)
  assert.equal(JSON.stringify(records), before)
})
