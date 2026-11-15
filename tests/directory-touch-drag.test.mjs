import assert from 'node:assert/strict'
import test from 'node:test'
import { watchDirectoryTouchGesture } from '../src/shapes/directory-touch-drag.mjs'

for (const [type, properties] of [
  ['pointerdown', { pointerType: 'touch', isPrimary: false }],
  ['touchstart', { touches: [{}, {}] }],
  ['fleet-gesture-active-change', { detail: { active: true } }],
]) test(`${type} cancels only the directory claim without consuming gestures`, () => {
  const target = new EventTarget()
  let cancels = 0
  let downstream = 0
  const cleanup = watchDirectoryTouchGesture(() => { cancels++ }, target)
  target.addEventListener(type, () => { downstream++ })
  const event = Object.assign(new Event(type, { cancelable: true }), properties)
  target.dispatchEvent(event)
  assert.equal(cancels, 1)
  assert.equal(downstream, 1)
  assert.equal(event.defaultPrevented, false)
  cleanup()
  target.dispatchEvent(event)
  assert.equal(cancels, 1, 'completed/cancelled drag detaches listeners')
})

test('one finger, mouse and inactive gestures do not cancel a name drag', () => {
  const target = new EventTarget()
  let cancels = 0
  const cleanup = watchDirectoryTouchGesture(() => { cancels++ }, target)
  for (const [type, properties] of [
    ['pointerdown', { pointerType: 'touch', isPrimary: true }],
    ['pointerdown', { pointerType: 'mouse', isPrimary: false }],
    ['touchstart', { touches: [{}] }],
    ['fleet-gesture-active-change', { detail: { active: false } }],
  ]) target.dispatchEvent(Object.assign(new Event(type), properties))
  assert.equal(cancels, 0)
  cleanup()
})
