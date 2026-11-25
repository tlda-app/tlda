import assert from 'node:assert/strict'
import test from 'node:test'
import { cameraIsAppMade, setCameraForApp, focusWithCameraReturn, returnFromCameraFocus } from '../src/appCameraMoves'

type Camera = { x: number; y: number; z: number }

// An editor whose store reports camera changes, once per change here (the
// real store reports once a frame).
function fakeEditor() {
  const listeners: Array<() => void> = []
  const editor = {
    camera: { x: 0, y: 0, z: 1 } as Camera,
    getCamera() { return this.camera },
    setCamera(camera: Camera) { this.camera = camera; listeners.forEach(fn => fn()) },
    store: { listen: (fn: () => void) => { listeners.push(fn); return () => {} } },
  }
  return editor
}

test('the camera the app set is the app\'s until another camera is seen', () => {
  const editor = fakeEditor()
  setCameraForApp(editor, { x: 0, y: -13, z: 1 })
  assert.equal(cameraIsAppMade(editor, editor.getCamera()), true)
})

test('the app sets A, the reader goes to B and back to exactly A: the return is the reader\'s', () => {
  const editor = fakeEditor()
  setCameraForApp(editor, { x: 0, y: -100, z: 1 })
  editor.setCamera({ x: 0, y: -140, z: 1 })
  assert.equal(cameraIsAppMade(editor, editor.getCamera()), false, 'B is the reader\'s')
  editor.setCamera({ x: 0, y: -100, z: 1 })
  assert.equal(cameraIsAppMade(editor, editor.getCamera()), false, 'and so is the return to A')
})

test('a camera that differs from the app\'s is the reader\'s before the store reports it', () => {
  const editor = fakeEditor()
  setCameraForApp(editor, { x: 0, y: -100, z: 1 })
  editor.camera = { x: 0, y: -140, z: 1 }
  assert.equal(cameraIsAppMade(editor, editor.getCamera()), false)
  editor.camera = { x: 0, y: -100, z: 1 }
  assert.equal(cameraIsAppMade(editor, editor.getCamera()), false, 'the mark expired when B was read')
})

test('only dismissal of the owning card restores a still-focused camera', () => {
  const editor = fakeEditor()
  const fit = { x: 37, y: -61, z: 0.72 }, focused = { x: -800, y: -210, z: 1 }
  editor.setCamera(fit)
  const open = () => focusWithCameraReturn(editor, 'card-a', () => editor.setCamera(focused))
  open()
  assert.equal(returnFromCameraFocus(editor, 'card-b'), false)
  assert.deepEqual(editor.getCamera(), focused)
  assert.equal(returnFromCameraFocus(editor, 'card-a'), true)
  assert.deepEqual(editor.getCamera(), fit)
  open()
  editor.setCamera({ ...focused, x: -50 })
  editor.setCamera(focused)
  assert.equal(returnFromCameraFocus(editor, 'card-a'), false)
  assert.deepEqual(editor.getCamera(), focused)
})
