import assert from 'node:assert/strict'
import test from 'node:test'

// cameraLink reads the page's address and storage when it loads.
const store = new Map<string, string>()
Object.assign(globalThis, {
  window: { location: { href: 'https://tlda.invalid/?project=p' } },
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v) } },
})
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { webdriver: false } })
const { holdDeckStill } = await import('../src/deckCameraHold')
const { cameraIsAppMade } = await import('../src/appCameraMoves')
const { setCameraLinked } = await import('../src/cameraLink')

const rect = (i: number, at: number, size = 1000, axis: 'x' | 'y' = 'y') =>
  axis === 'y'
    ? { index: i, indexh: i, indexv: 0, x: 0, y: at, width: 1290, height: size }
    : { index: i, indexh: i, indexv: 0, x: at, y: 0, width: size, height: 1000 }

function fakeEditor(axis: 'x' | 'y' = 'y') {
  const state = {
    camera: axis === 'y' ? { x: 0, y: -4300, z: 1 } : { x: -4300, y: 0, z: 1 },
    inputs: { isPointing: false, isPanning: false, isDragging: false },
    moving: false,
  }
  const editor = {
    inputs: state.inputs,
    getCamera: () => state.camera,
    // As in the pinned tldraw, any setCamera (zero-duration included) marks
    // the camera as moving for 64 ms; the tests end that window themselves.
    setCamera: (camera: { x: number; y: number; z: number }) => { state.camera = camera; state.moving = true },
    getCameraOptions: () => ({ isLocked: false }),
    getCameraState: () => (state.moving ? 'moving' : 'idle'),
    getShapePageBounds: () => ({ x: 0, y: 0, w: 9000, h: 9000, collides: () => true }),
    // A 1000-unit view: its centre is 500 past the camera's edge.
    getViewportPageBounds: () => ({ center: { x: -state.camera.x + 500, y: -state.camera.y + 500 } }),
  }
  return { editor: editor as never, state }
}

// Slide 2 starts above the view, slide 3 (at 4000) is under its centre.
const before = (axis: 'x' | 'y' = 'y') => [rect(0, 0, 1000, axis), rect(1, 2000, 1000, axis), rect(2, 4000, 1000, axis), rect(3, 6000, 1000, axis)]
const grown = (by: number, axis: 'x' | 'y' = 'y') => [rect(0, 0, 1000, axis), rect(1, 2000, 1000 + by, axis), rect(2, 4000 + by, 1000, axis), rect(3, 6000 + by, 1000, axis)]

test('a slide above the view growing leaves the slide in view where it was, and the move is the app\'s', () => {
  const { editor, state } = fakeEditor()
  holdDeckStill(editor, 'deck', before(), 'y')
  holdDeckStill(editor, 'deck', grown(13), 'y')
  assert.equal(state.camera.y, -4313, 'the camera follows the slide by exactly the 13 units it moved')
  assert.equal(cameraIsAppMade(editor, state.camera), true, 'following and the recording see the app\'s camera')
  holdDeckStill(editor, 'deck', grown(0), 'y')
  assert.equal(state.camera.y, -4300, 'the dip back is followed too')
  state.moving = false
  state.camera = { ...state.camera, y: -4400 }
  assert.equal(cameraIsAppMade(editor, state.camera), false, 'a camera the reader set is the reader\'s')
})

test('the slide at the centre changing its own height keeps its top fixed: nothing moves', () => {
  const { editor, state } = fakeEditor()
  holdDeckStill(editor, 'deck', before(), 'y')
  holdDeckStill(editor, 'deck', [rect(0, 0), rect(1, 2000), rect(2, 4000, 1200), rect(3, 6200)], 'y')
  assert.equal(state.camera.y, -4300)
})

test('an interaction in progress keeps the reader\'s camera; a finished pan is respected', () => {
  const { editor, state } = fakeEditor()
  holdDeckStill(editor, 'deck', before(), 'y')
  state.inputs.isPanning = true
  holdDeckStill(editor, 'deck', grown(13), 'y')
  assert.equal(state.camera.y, -4300, 'no correction during a pan')
  state.inputs.isPanning = false
  state.moving = true
  holdDeckStill(editor, 'deck', grown(26), 'y')
  assert.equal(state.camera.y, -4300, 'no correction while the camera is moving')
  state.moving = false
  // The reader panned up to slide 1 between reports; slide 1 is above the
  // change, so nothing they now see moves and the camera stays theirs.
  state.camera = { ...state.camera, y: -1800 }
  holdDeckStill(editor, 'deck', grown(39), 'y')
  assert.equal(state.camera.y, -1800)
})

test('with cameras linked, nothing is corrected: a peer or presenter governs the camera', () => {
  const { editor, state } = fakeEditor()
  holdDeckStill(editor, 'deck', before(), 'y')
  setCameraLinked(true)
  try {
    holdDeckStill(editor, 'deck', grown(13), 'y')
    assert.equal(state.camera.y, -4300)
  } finally {
    setCameraLinked(false)
  }
})

test('across, the slide\'s left edge is held', () => {
  const { editor, state } = fakeEditor('x')
  holdDeckStill(editor, 'deck', before('x'), 'x')
  holdDeckStill(editor, 'deck', grown(20, 'x'), 'x')
  assert.equal(state.camera.x, -4320)
})

test('a new editor starts with no remembered layout', () => {
  const first = fakeEditor()
  holdDeckStill(first.editor, 'deck', before(), 'y')
  const second = fakeEditor()
  holdDeckStill(second.editor, 'deck', grown(13), 'y')
  assert.equal(second.state.camera.y, -4300, 'the first layout an editor sees is its baseline')
})

test('two layout changes inside the moving window after the hold\'s own move are both held, and a later unchanged report moves nothing', () => {
  const { editor, state } = fakeEditor()
  holdDeckStill(editor, 'deck', before(), 'y')
  holdDeckStill(editor, 'deck', grown(13), 'y')
  assert.equal(state.moving, true, 'the hold\'s own setCamera left the camera moving')
  holdDeckStill(editor, 'deck', grown(20), 'y')
  assert.equal(state.camera.y, -4320, 'the second change, 7 more units, is held too')
  state.moving = false
  holdDeckStill(editor, 'deck', grown(20), 'y')
  assert.equal(state.camera.y, -4320)
})

test('a reader\'s camera move inside that window is the reader\'s: no correction', () => {
  const { editor, state } = fakeEditor()
  holdDeckStill(editor, 'deck', before(), 'y')
  holdDeckStill(editor, 'deck', grown(13), 'y')
  // A wheel scroll: no pointer state, the camera moving, and not where the app put it.
  editor.setCamera({ ...state.camera, y: -4350 })
  holdDeckStill(editor, 'deck', grown(20), 'y')
  assert.equal(state.camera.y, -4350)
})
