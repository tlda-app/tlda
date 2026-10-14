import test from 'node:test'
import assert from 'node:assert/strict'
import { memberLayers, setLayerVisible, setWriteTarget } from '../src/classroom/bookLayers.ts'

// The two cardinalities, from Skip 02:08 EDT: "you select any number of layers
// to be visible and one to be the current write target."
//
// These are the rules that rot quietly. A write target that is hidden, or two
// layers that both take marks, does not throw — it puts someone's work
// somewhere they are not looking.

test('the default write target is the book layer, so an untouched control writes where it already did', () => {
  const state = memberLayers()
  assert.equal(state.target, 'common')
  assert.ok(state.layers.every(l => l.visible), 'a layer started hidden')
})

test('visibility is many and independent of the write target', () => {
  let state = memberLayers()
  state = setWriteTarget(state, 'mine')
  state = setLayerVisible(state, 'common', false)

  assert.equal(state.target, 'mine', 'hiding a layer moved the write target')
  assert.equal(state.layers.find(l => l.id === 'common').visible, false)
  // Hiding hides. It does not remove the layer or change what it holds.
  assert.equal(state.layers.length, 2, 'hiding a layer removed it')
})

test('the write target cannot be hidden — it is what you are writing', () => {
  let state = memberLayers()
  const hidden = setLayerVisible(state, 'common', false)
  assert.equal(hidden.layers.find(l => l.id === 'common').visible, true, 'the write target was hidden')

  // And the same layer hides freely once it is no longer the target.
  state = setWriteTarget(state, 'mine')
  state = setLayerVisible(state, 'common', false)
  assert.equal(state.layers.find(l => l.id === 'common').visible, false)
})

test('targeting a hidden layer shows it rather than being refused', () => {
  let state = memberLayers()
  state = setWriteTarget(state, 'mine')
  state = setLayerVisible(state, 'common', false)
  state = setWriteTarget(state, 'common')

  assert.equal(state.target, 'common')
  assert.equal(state.layers.find(l => l.id === 'common').visible, true, 'the write target ended up invisible')
})

test('exactly one layer is the write target, always', () => {
  let state = memberLayers()
  for (const id of ['mine', 'common', 'mine']) {
    state = setWriteTarget(state, id)
    assert.equal(state.target, id)
  }
  // The target is a single field rather than a flag per layer, so two targets
  // are unrepresentable — this asserts the shape stayed that way.
  assert.equal(typeof state.target, 'string')
  assert.ok(!('isTarget' in state.layers[0]), 'a per-layer target flag reappeared and can disagree with state.target')
})

test("anyone with an identity has the book's layer and their own, and nobody else's", () => {
  // Skip, 2026-10-14, on an instructor page that mounted a layer per student
  // on the roll: "i frankly dont need to have student layers at all for this;
  // it's just packaging shit on a layer of mine and sending it".
  const state = memberLayers()
  assert.equal(state.target, 'common')
  assert.deepEqual(state.layers.map(layer => layer.id), ['common', 'mine'])
  assert.ok(state.layers.every(layer => layer.targetable), 'a layer of their own is not writable')
  assert.equal(setWriteTarget(state, 'mine').target, 'mine')
})
