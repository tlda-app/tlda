import assert from 'node:assert/strict'
import test, { after, afterEach, beforeEach, describe } from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body><div id="editor"></div></body>', { pretendToBeVisual: true, url: 'https://example.test' })
for (const key of ['window', 'document', 'CustomEvent', 'localStorage', 'sessionStorage', 'location', 'navigator', 'Element', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'DOMParser', 'XMLSerializer', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
}
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
Object.defineProperty(document, 'fonts', { value: { add() {}, delete() {}, check: () => true, ready: Promise.resolve() } })
dom.window.Element.prototype.hasPointerCapture = () => false
Object.defineProperty(navigator, 'onLine', { value: false })
const originalFetch = globalThis.fetch
globalThis.fetch = async () => new Response(null, { status: 204 })
// jsdom has no browser BroadcastChannel. Do not let tldraw open Node's
// ref-counted channel for its cross-tab user-preference synchronization.
const originalBroadcastChannel = globalThis.BroadcastChannel
Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true, writable: true })
Object.assign(window, { __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, pages: 'store', basePath: '/', licenseKey: '' } })
// The eraser imports the fleet's module-level census. Own that browser timer
// in this unit harness so importing the real tool does not keep Node alive.
const originalSetInterval = globalThis.setInterval
const intervals = new Set<ReturnType<typeof setInterval>>()
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const timer = originalSetInterval(...args)
  timer.unref()
  intervals.add(timer)
  return timer
}) as typeof setInterval

const { Editor, createTLStore, defaultShapeUtils, defaultBindingUtils, defaultTools, defaultShapeTools, DefaultColorStyle, Vec, Box } = await import('tldraw')
const { PenTool } = await import('../src/tools/PenTool/PenTool')
const { RibbonHighlightTool } = await import('../src/tools/RibbonHighlightTool')
const { RibbonEraserTool } = await import('../src/tools/RibbonEraserTool')
const { SoftAxisHandTool } = await import('../src/tools/SoftAxisHandTool')
const { TextSelectTool } = await import('../src/tools/TextSelectTool')
const { togglePencilBrowse, pencilHoldGestures } = await import('../src/tools/pencilGestures')
// The hold gestures ship off. The tests below exercise the gesture code itself, so
// they run with it on; the tests that assert the shipped default turn it off.
pencilHoldGestures.enabled = true
const { beginPenToolWheel, penToolWheel, penToolWheelView, penWheelClicker, wheelColorAt, wheelIcon, wheelRadius, wheelTargetAt, WHEEL_COLORS, WHEEL_TARGETS } = await import('../src/tools/penToolWheel')
const { keepDeckPresentation, setDeckNavActive, DECK_STEP_EVENT } = await import('../src/deckNavHandshake')
const { setPref } = await import('../src/preferences')
setPref('pen-tool-wheel', false)
const { pickButtonHighlightSlot } = await import('../src/highlighterSlots')
const { attachBrowsePencilGestures } = await import('../src/tools/browsePencilGestures')
const { attachCanvasClipInput } = await import('../src/canvas-clip-input')
describe('Pencil teaching gestures', () => {
after(() => {
  dom.window.close()
  for (const timer of intervals) clearInterval(timer)
  globalThis.setInterval = originalSetInterval
  globalThis.BroadcastChannel = originalBroadcastChannel
  globalThis.fetch = originalFetch
})

function setup(candidate = true) {
  const container = document.getElementById('editor')!
  const editor = new Editor({
    store: createTLStore({ shapeUtils: defaultShapeUtils, bindingUtils: defaultBindingUtils }),
    shapeUtils: defaultShapeUtils, bindingUtils: defaultBindingUtils,
    tools: candidate
      ? [...[...defaultTools, ...defaultShapeTools].filter(tool => !['draw', 'highlight', 'eraser', 'hand'].includes(tool.id)), PenTool, RibbonHighlightTool, RibbonEraserTool, SoftAxisHandTool, TextSelectTool]
      : [...defaultTools, ...defaultShapeTools],
    getContainer: () => container, initialState: 'draw',
  })
  const pointer = (name: 'pointer_down' | 'pointer_move' | 'pointer_up', x: number, y: number, isPen = true, viewportId?: string) => {
    editor.dispatch({ type: 'pointer', name, target: 'canvas', point: new Vec(x, y, 0.5), pointerId: 1, button: 0, isPen, viewportId, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false })
    editor.dispatch({ type: 'misc', name: 'tick', elapsed: 16 })
  }
  return { editor, pointer }
}

test('docview ink follows its moved and scaled frame independently of the main camera', () => {
  const { editor, pointer } = setup()
  const id = 'docview-input'
  const camera = { x: -40, y: -600, z: 0.5 }
  const element = document.createElement('div')
  Object.defineProperty(element, 'clientWidth', { value: 500 })
  let frame = { left: 300, top: 100, width: 500, height: 300 }
  element.getBoundingClientRect = () => frame as DOMRect
  const unregister = editor.registerViewport({ id, camera, screenBounds: { x: -400, y: -200, w: 500, h: 300 } })
  let detach = () => {}
  const stroke = (x: number, y: number) => {
    pointer('pointer_down', x, y, true, id)
    const shape = editor.getCurrentPageShapes().find(s => s.type === 'draw')!
    pointer('pointer_move', x + 30, y + 2, true, id)
    pointer('pointer_up', x + 30, y + 2, true, id)
    editor.undo()
    return shape
  }
  try {
    const control = stroke(350, 150)
    assert.notEqual(control.x, 50 / camera.z - camera.x, 'stale-frame positive control must measure the defect')
    detach = attachCanvasClipInput(editor, id, element, camera)
    for (const [index, nextFrame] of [
      { left: 300, top: 100, width: 500, height: 300 },
      { left: 10, top: 350, width: 750, height: 450 },
      { left: 750, top: 50, width: 250, height: 150 },
    ].entries()) {
      frame = nextFrame
      editor.setCamera({ x: 400 - index * 500, y: -index * 2000, z: 1 + index * 0.5 })
      const z = camera.z * frame.width / 500
      for (const [dx, dy] of [[5, 5], [50, 75], [frame.width - 40, frame.height - 20]]) {
        const shape = stroke(frame.left + dx, frame.top + dy)
        assert.ok(Math.abs(shape.x - (dx / z - camera.x)) < 0.001)
        assert.ok(Math.abs(shape.y - (dy / z - camera.y)) < 0.001)
      }
    }
    assert.equal(editor.getCurrentPageShapes().length, 0)
  } finally { detach(); unregister(); editor.dispose() }
})

test('docview point and scribble erasers hit the same marks while the main canvas culls them', () => {
  const { editor, pointer } = setup()
  const id = 'docview-erase'
  editor.updateViewportScreenBounds(new Box(0, 0, 800, 600))
  const unregister = editor.registerViewport({ id, camera: { x: 0, y: -3000, z: 1 }, screenBounds: { x: 0, y: 0, w: 500, h: 300 } })
  try {
    for (const [tool, y] of [['draw', 100], ['highlight', 200]] as const) {
      editor.setCurrentTool(tool)
      pointer('pointer_down', 100, y, true, id)
      pointer('pointer_move', 180, y, true, id)
      pointer('pointer_up', 180, y, true, id)
    }
    const ids = editor.getCurrentPageShapes().map(s => s.id)
    assert.equal(ids.length, 2)
    assert.ok(ids.every(id => !editor.getCurrentPageRenderingShapesSorted().some(s => s.id === id)), 'positive control: marks are outside the main canvas')
    editor.setCurrentTool('eraser')
    pointer('pointer_down', 140, 100, true, id)
    pointer('pointer_up', 140, 100, true, id)
    assert.equal(editor.getCurrentPageShapes().length, 1, 'point erase sees the docview mark')
    pointer('pointer_down', 60, 200, true, id)
    pointer('pointer_move', 140, 200, true, id)
    pointer('pointer_up', 140, 200, true, id)
    assert.equal(editor.getCurrentPageShapes().length, 0, 'scribble erase sees the other docview mark')
    assert.equal(editor.getCurrentToolId(), 'eraser')
  } finally { unregister(); editor.dispose() }
})

test('corner rows select the same color, with pen above highlighter', () => {
  const rect = { left: 900, top: 700, bottom: 727 }
  assert.deepEqual(pickButtonHighlightSlot(880, 710, rect, [1, 2, 3], 4), { index: 3, pen: false })
  assert.deepEqual(pickButtonHighlightSlot(880, 680, rect, [1, 2, 3], 4), { index: 3, pen: true })
  assert.deepEqual(pickButtonHighlightSlot(850, 680, rect, [1, 2, 3], 4), { index: 2, pen: true })
  assert.deepEqual(pickButtonHighlightSlot(914, 680, rect, [1, 2, 3], 4), { index: 4, pen: true })
})

test('hold allows 12 screen pixels of wobble across drawing tools and zoom without changing tap or drawing intent', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  for (const zoom of [0.5, 1, 2]) {
    for (const tool of ['draw', 'highlight']) {
      const { editor, pointer } = setup()
      try {
        editor.setCamera({ x: 0, y: 0, z: zoom })
        editor.setCurrentTool(tool)
        pointer('pointer_down', 100, 100)
        pointer('pointer_move', 112, 100)
        t.mock.timers.tick(499)
        assert.equal(editor.getCurrentToolId(), tool)
        t.mock.timers.tick(1)
        assert.equal(editor.getCurrentToolId(), 'eraser', `${tool} accepts 12 physical pixels at zoom ${zoom}`)
        pointer('pointer_up', 112, 100)
        assert.equal(editor.getCurrentToolId(), 'select', 'unused eraser toggles to Browse')
        editor.setCurrentTool(tool)
        assert.equal(editor.getCurrentPageShapes().length, 0)
        pointer('pointer_down', 100, 100)
        pointer('pointer_move', 113, 100)
        t.mock.timers.tick(1000)
        assert.equal(editor.getCurrentToolId(), tool, 'deliberate drawing cancels the hold')
        pointer('pointer_up', 113, 100)
        assert.equal(editor.getCurrentPageShapes().length, 1)
        // Repeated short strokes remain ink; there is no double-tap mode gesture.
        for (let i = 0; i < 2; i++) {
          pointer('pointer_down', 200, 200)
          pointer('pointer_move', 210, 200)
          pointer('pointer_up', 210, 200)
        }
        assert.equal(editor.getCurrentToolId(), tool)
        assert.equal(editor.getCurrentPageShapes().length, 3)
      } finally { editor.dispose() }
    }
  }
})

test('Browse iframe hold uses screen-space wobble and retains the docview viewport through lift', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  for (const scale of [0.5, 1, 2]) {
    const { editor, pointer } = setup()
    const id = 'browse-docview'
    const unregister = editor.registerViewport({ id, camera: { x: 0, y: -3000, z: 1 }, screenBounds: { x: 0, y: 0, w: 1000 * scale, h: 800 * scale } })
    const host = document.createElement('div')
    host.dataset.viewportId = id
    const frame = document.createElement('iframe')
    host.append(frame)
    document.body.append(host)
    Object.defineProperties(frame, { clientWidth: { value: 1000 }, clientHeight: { value: 800 } })
    frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000 * scale, height: 800 * scale }) as DOMRect
    const body = frame.contentDocument!.body
    frame.contentDocument!.documentElement.hasPointerCapture = () => false
    body.setPointerCapture = () => {}
    body.hasPointerCapture = () => false
    body.releasePointerCapture = () => {}
    // A real tool-created mark in this viewport is the eraser target.
    pointer('pointer_down', 100 * scale, 100 * scale, true, id)
    pointer('pointer_move', 160 * scale, 100 * scale, true, id)
    pointer('pointer_up', 160 * scale, 100 * scale, true, id)
    togglePencilBrowse(editor)
    const detach = attachBrowsePencilGestures(editor, frame.contentDocument!, frame)
    try {
      penEvent(body, 'pointerdown', 100, 100)
      penEvent(body, 'pointermove', 100 + 12 / scale, 100)
      t.mock.timers.tick(499)
      assert.equal(editor.getCurrentToolId(), 'select')
      t.mock.timers.tick(1)
      assert.equal(editor.getCurrentToolId(), 'eraser')
      penEvent(body, 'pointermove', 140, 100)
      penEvent(body, 'pointerup', 140, 100)
      assert.equal(editor.getCurrentToolId(), 'select')
      assert.equal(editor.getCurrentPageShapes().length, 0, 'hold erases the mark in the docview rather than the main camera')
      penEvent(body, 'pointerdown', 100, 100)
      penEvent(body, 'pointermove', 100 + 13 / scale, 100)
      t.mock.timers.tick(1000)
      assert.equal(editor.getCurrentToolId(), 'select', 'larger movement cancels the Browse hold')
      penEvent(body, 'pointerup', 100 + 13 / scale, 100)
    } finally { detach(); host.remove(); unregister(); editor.dispose() }
  }
})

test('Browse hold reaches docview content inside the HUD foreground while controls stay native', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor } = setup()
  const id = 'hud-docview'
  const unregister = editor.registerViewport({ id, camera: { x: 0, y: -3000, z: 1 }, screenBounds: { x: 0, y: 0, w: 500, h: 300 } })
  const surface = document.createElement('div')
  surface.className = 'tl-canvas'
  surface.innerHTML = '<div class="tl-canvas__in-front"><div class="fleet-docview"><div data-viewport-id="hud-docview"><div class="clip-panel-canvas"><div class="clip-panel-wheel-capture"></div><button>native control</button></div></div></div><div class="other-hud-control"></div></div>'
  document.body.append(surface)
  const content = surface.querySelector<HTMLElement>('.clip-panel-wheel-capture')!
  content.setPointerCapture = () => {}
  content.hasPointerCapture = () => false
  content.releasePointerCapture = () => {}
  editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
  togglePencilBrowse(editor)
  const detach = attachBrowsePencilGestures(editor, surface)
  try {
    for (const control of [surface.querySelector('button')!, surface.querySelector('.other-hud-control')!]) {
      penEvent(control, 'pointerdown', 100, 100)
      t.mock.timers.tick(500)
      assert.equal(editor.getCurrentToolId(), 'select', 'native controls do not start a hold')
      penEvent(control, 'pointerup', 100, 100)
    }
    penEvent(content, 'pointerdown', 100, 100)
    t.mock.timers.tick(499)
    assert.equal(editor.getCurrentToolId(), 'select')
    t.mock.timers.tick(1)
    assert.equal(editor.getCurrentToolId(), 'eraser', 'docview content is not excluded by its foreground ancestor')
    assert.equal(editor.inputs.getCurrentPagePoint().y, 3100, 'the hold keeps the docview viewport')
    penEvent(content, 'pointerup', 100, 100)
    assert.equal(editor.getCurrentToolId(), 'draw')
    assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
    assert.equal(editor.getCurrentPageShapes().length, 0)
  } finally { detach(); surface.remove(); unregister(); editor.dispose() }
})

test('Browse hold preserves an existing capture owner through an unused lift and still cancels genuine capture loss', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  for (const initialOwner of ['implicit', 'ancestor'] as const) {
    for (const tool of ['draw', 'highlight'] as const) {
      const { editor, pointer } = setup()
      const surface = document.createElement('div')
      surface.className = 'tl-canvas'
      const target = document.createElement('div')
      surface.append(target)
      document.body.append(surface)
      let captured: Element | undefined
      const pendingLoss: Element[] = []
      for (const element of [target, surface]) {
        element.setPointerCapture = () => {
          if (captured && captured !== element) pendingLoss.push(captured)
          captured = element
        }
        element.hasPointerCapture = () => captured === element
        element.releasePointerCapture = () => { if (captured === element) captured = undefined }
      }
      const flushCaptureLoss = () => {
        for (const element of pendingLoss.splice(0)) penEvent(element, 'lostpointercapture', 100, 100)
      }
      editor.setCurrentTool(tool)
      editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
      togglePencilBrowse(editor)
      const detach = attachBrowsePencilGestures(editor, surface)
      try {
        for (const ending of ['pointerup', 'erase', 'lostpointercapture'] as const) {
          if (ending === 'erase') {
            editor.setCurrentTool(tool)
            pointer('pointer_down', 300, 100)
            pointer('pointer_move', 380, 100)
            pointer('pointer_up', 380, 100)
            assert.equal(editor.getCurrentPageShapes().length, 1, 'actual ink is the erase positive control')
            togglePencilBrowse(editor)
          }
          penEvent(target, 'pointerdown', 100, 100)
          // Native canvas input captures its currentTarget; direct input may
          // instead already have implicit capture on the pressed element.
          captured = initialOwner === 'ancestor' ? surface : target
          pointer('pointer_down', 100, 100)
          t.mock.timers.tick(500)
          assert.equal(editor.getCurrentToolId(), 'eraser')
          // Capture transfer emits lostpointercapture before the next event.
          flushCaptureLoss()
          assert.equal(editor.getCurrentToolId(), 'eraser', `${tool}/${initialOwner}: taking over the hold must not cancel it`)
          const owner = captured!
          if (ending === 'lostpointercapture') captured = undefined
          if (ending === 'erase') {
            penEvent(owner, 'pointermove', 340, 100)
            penEvent(owner, 'pointerup', 340, 100)
          } else penEvent(owner, ending, 100, 100)
          assert.equal(editor.getCurrentToolId(), ending === 'pointerup' ? tool : 'select')
          assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
          assert.equal(editor.getCurrentPageShapes().length, 0)
          editor.setCurrentTool('select')
        }
      } finally { detach(); surface.remove(); editor.dispose() }
    }
  }
})

test('control: the unmodified drawing tool retains its ink after a one-second hold', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor, pointer } = setup(false)
  try {
    pointer('pointer_down', 100, 100)
    t.mock.timers.tick(1000)
    assert.equal(editor.getCurrentToolId(), 'draw')
    assert.equal(editor.getCurrentPageShapes().filter(s => s.type === 'draw').length, 1)
    pointer('pointer_up', 100, 100)
  } finally { editor.dispose() }
})

test('Pencil hold erases on the same stroke and restores the drawing tool and color', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor, pointer } = setup()
  try {
    editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
    pointer('pointer_down', 300, 100)
    pointer('pointer_move', 380, 100)
    pointer('pointer_up', 380, 100)
    pointer('pointer_down', 100, 100)
    assert.equal(editor.getCurrentPageShapes().filter(s => s.type === 'draw').length, 2, 'ink starts on down')
    pointer('pointer_move', 104, 102)
    t.mock.timers.tick(499)
    assert.equal(editor.getCurrentToolId(), 'draw')
    t.mock.timers.tick(1)
    assert.equal(editor.getCurrentToolId(), 'eraser')
    assert.equal(editor.getCurrentPageShapes().filter(s => s.type === 'draw').length, 1, 'hold removes its own ink and preserves the earlier stroke')
    pointer('pointer_move', 340, 100)
    pointer('pointer_up', 340, 100)
    assert.equal(editor.getCurrentPageShapes().filter(s => s.type === 'draw').length, 0, 'movement during the same stroke erases the target')
    assert.equal(editor.getCurrentToolId(), 'draw')
    assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
  } finally { editor.dispose() }
})

test('a stationary eraser hit preserves mode only when the marked shape was actually deleted', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  for (const deletionSucceeds of [true, false]) {
    const { editor, pointer } = setup()
    try {
      pointer('pointer_down', 100, 100)
      pointer('pointer_move', 180, 100)
      pointer('pointer_up', 180, 100)
      const oldId = editor.getCurrentPageShapes()[0].id
      pointer('pointer_down', 140, 100)
      t.mock.timers.tick(500)
      assert.equal(editor.getCurrentToolId(), 'eraser')
      assert.ok(editor.getErasingShapeIds().includes(oldId), 'the stationary eraser really hit the earlier ink')
      // A hit list alone must not decide the result when deletion is refused.
      const mock = deletionSucceeds ? undefined : t.mock.method(editor, 'deleteShapes', () => editor)
      pointer('pointer_up', 140, 100)
      assert.equal(editor.getCurrentToolId(), deletionSucceeds ? 'draw' : 'select')
      assert.equal(!!editor.getShape(oldId), !deletionSucceeds)
      mock?.mock.restore()
    } finally { editor.dispose() }
  }
})

test('a single Pencil dot completes, distant taps remain dots, and mouse input never activates hold', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor, pointer } = setup()
  try {
    pointer('pointer_down', 200, 200)
    pointer('pointer_up', 200, 200)
    t.mock.timers.tick(100)
    pointer('pointer_down', 400, 200)
    pointer('pointer_up', 400, 200)
    t.mock.timers.tick(350)
    assert.equal(editor.getCurrentToolId(), 'draw')
    assert.equal(editor.getCurrentPageShapes().filter(s => s.type === 'draw' && s.props.isComplete).length, 2)
    pointer('pointer_down', 600, 200, false)
    t.mock.timers.tick(1100)
    assert.equal(editor.getCurrentToolId(), 'draw')
    pointer('pointer_up', 600, 200, false)
    assert.equal(editor.getCurrentPageShapes().filter(s => s.type === 'draw' && s.props.isComplete).length, 3)
  } finally { editor.dispose() }
})

test('drawing hold and temporary eraser survive internal iframe focus but cancel when the app loses focus', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  let appFocused = true
  t.mock.method(document, 'hasFocus', () => appFocused)
  for (const tool of ['draw', 'highlight']) {
    const { editor, pointer } = setup()
    try {
      appFocused = true
      editor.setCurrentTool(tool)
      editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
      pointer('pointer_down', 100, 100)
      window.dispatchEvent(new dom.window.Event('blur'))
      t.mock.timers.tick(1000)
      assert.equal(editor.getCurrentToolId(), 'eraser', `${tool}: internal focus must preserve the hold`)
      window.dispatchEvent(new dom.window.Event('blur'))
      assert.equal(editor.getCurrentToolId(), 'eraser', `${tool}: internal focus must preserve erasing`)
      appFocused = false
      window.dispatchEvent(new dom.window.Event('blur'))
      assert.equal(editor.getCurrentToolId(), tool, 'external blur restores the original drawing tool')
      assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
      assert.equal(editor.getCurrentPageShapes().length, 0, 'cancellation leaves no provisional ink')
      pointer('pointer_up', 100, 100)
    } finally { editor.dispose() }
  }
})

test('highlighter hold restores on blur and pointer cancellation without retaining a dab', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor, pointer } = setup()
  try {
    editor.setCurrentTool('highlight')
    editor.setStyleForNextShapes(DefaultColorStyle, 'yellow')
    for (const name of ['blur', 'pointercancel', 'lostpointercapture']) {
      pointer('pointer_down', 100, 100)
      t.mock.timers.tick(1000)
      assert.equal(editor.getCurrentToolId(), 'eraser')
      const event = new dom.window.Event(name)
      Object.defineProperty(event, 'pointerId', { value: 1 })
      window.dispatchEvent(event)
      assert.equal(editor.getCurrentToolId(), 'highlight', name)
      assert.equal(editor.getCurrentPageShapes().filter(s => s.type === 'highlight').length, 0)
      assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'yellow')
      pointer('pointer_up', 100, 100)
    }
  } finally { editor.dispose() }
})

function penEvent(target: Element | Document, name: string, x: number, y: number, pointerType = 'pen', pointerId = 2) {
  const event = new dom.window.MouseEvent(name, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 })
  Object.defineProperties(event, { pointerType: { value: pointerType }, pointerId: { value: pointerId }, isPrimary: { value: true }, pressure: { value: 0.5 } })
  target.dispatchEvent(event)
  return event
}

test('Browse taps and double-taps leave native controls, fingers and mode unchanged', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor } = setup()
  const surface = document.createElement('div')
  surface.className = 'tl-canvas'
  document.body.append(surface)
  togglePencilBrowse(editor)
  const detach = attachBrowsePencilGestures(editor, surface)
  try {
    const button = document.createElement('button')
    surface.append(button)
    for (const target of [button, surface]) {
      const type = target === button ? 'pen' : 'touch'
      for (let i = 0; i < 2; i++) {
        assert.equal(penEvent(target, 'pointerdown', 100, 100, type).defaultPrevented, false)
        penEvent(target, 'pointerup', 100, 100, type)
      }
    }
    assert.equal(editor.getCurrentToolId(), 'select')
    penEvent(surface, 'pointerdown', 100, 100)
    penEvent(surface, 'pointerup', 100, 100)
    penEvent(surface, 'lostpointercapture', 100, 100)
    t.mock.timers.tick(100)
    penEvent(surface, 'pointerdown', 102, 102)
    penEvent(surface, 'pointerup', 102, 102)
    assert.equal(editor.getCurrentToolId(), 'select')
  } finally { detach(); surface.remove(); editor.dispose() }
})

test('unrelated touch cancellation preserves the active browse Pencil hold and temporary eraser', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor } = setup()
  const surface = document.createElement('div')
  surface.className = 'tl-canvas'
  document.body.append(surface)
  const captured = new Set<number>()
  surface.setPointerCapture = id => { captured.add(id) }
  surface.hasPointerCapture = id => captured.has(id)
  surface.releasePointerCapture = id => { captured.delete(id) }
  togglePencilBrowse(editor)
  const detach = attachBrowsePencilGestures(editor, surface)
  try {
    for (const ending of ['pointerup', 'pointercancel']) {
      penEvent(surface, 'pointerdown', 100, 100, 'pen', 2)
      t.mock.timers.tick(250)
      penEvent(surface, 'pointercancel', 100, 100, 'touch', 3)
      t.mock.timers.tick(250)
      assert.equal(editor.getCurrentToolId(), 'eraser', 'finger cancellation preserves the Pencil hold timer')
      assert.equal(captured.has(2), true)
      penEvent(surface, 'pointercancel', 100, 100, 'touch', 3)
      assert.equal(editor.getCurrentToolId(), 'eraser', 'finger cancellation preserves the temporary eraser')
      assert.equal(captured.has(2), true)
      penEvent(surface, 'pointermove', 140, 100, 'pen', 2)
      editor.dispatch({ type: 'misc', name: 'tick', elapsed: 16 })
      assert.equal(editor.inputs.getCurrentScreenPoint().x, 140, 'the original Pencil still drives the same stroke')
      penEvent(surface, ending, 140, 100, 'pen', 2)
      assert.equal(editor.getCurrentToolId(), ending === 'pointerup' ? 'draw' : 'select', `the Pencil's own ${ending} finishes the gesture`)
      assert.equal(captured.has(2), false)
      editor.setCurrentTool('select')
    }
    penEvent(surface, 'pointerdown', 100, 100, 'pen', 2)
    t.mock.timers.tick(250)
    penEvent(surface, 'pointercancel', 100, 100, 'pen', 2)
    t.mock.timers.tick(500)
    assert.equal(editor.getCurrentToolId(), 'select', 'the Pencil cancellation clears its own pending hold')
    assert.equal(captured.has(2), false)
  } finally { detach(); surface.remove(); editor.dispose() }
})

test('entering the Browse iframe preserves the first hold, while leaving the app cancels without toggling', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  let appFocused = true
  t.mock.method(document, 'hasFocus', () => appFocused)
  const { editor } = setup()
  const frame = document.createElement('iframe')
  document.body.append(frame)
  Object.defineProperties(frame, { clientWidth: { value: 1000 }, clientHeight: { value: 800 } })
  frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800 }) as DOMRect
  const body = frame.contentDocument!.body
  frame.contentDocument!.documentElement.hasPointerCapture = () => false
  let captured = false
  body.setPointerCapture = () => { captured = true }
  body.hasPointerCapture = () => captured
  body.releasePointerCapture = () => { captured = false }
  editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
  togglePencilBrowse(editor)
  const detach = attachBrowsePencilGestures(editor, frame.contentDocument!, frame)
  try {
    penEvent(body, 'pointerdown', 100, 100)
    // Native focus enters the iframe after the first pointerdown. The parent
    // window blurs while its document still has focus within the application.
    window.dispatchEvent(new dom.window.Event('blur'))
    penEvent(body, 'pointerup', 100, 100)
    t.mock.timers.tick(100)
    penEvent(body, 'pointerdown', 102, 102)
    penEvent(body, 'pointerup', 102, 102)
    assert.equal(editor.getCurrentToolId(), 'select', 'a tap pair no longer toggles tools')
    assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
    penEvent(body, 'pointerdown', 100, 100)
    window.dispatchEvent(new dom.window.Event('blur'))
    t.mock.timers.tick(1000)
    assert.equal(editor.getCurrentToolId(), 'eraser', 'iframe focus does not cancel the pending hold')
    window.dispatchEvent(new dom.window.Event('blur'))
    assert.equal(editor.getCurrentToolId(), 'eraser', 'iframe focus must also preserve the active temporary eraser')
    appFocused = false
    window.dispatchEvent(new dom.window.Event('blur'))
    assert.equal(editor.getCurrentToolId(), 'select', 'leaving the app cancels the temporary eraser')
    assert.equal(captured, false)
    penEvent(body, 'pointerdown', 100, 100)
    window.dispatchEvent(new dom.window.Event('blur'))
    t.mock.timers.tick(1000)
    assert.equal(editor.getCurrentToolId(), 'select', 'leaving the app also cancels a pending hold')
    assert.equal(editor.getCurrentPageShapes().length, 0)
  } finally { detach(); frame.remove(); editor.dispose() }
})

test('moving ink cancels hold and tap pairs remain completed ink; an unused hold toggles Browse', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor, pointer } = setup()
  try {
    editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
    pointer('pointer_down', 100, 100)
    pointer('pointer_move', 160, 100)
    t.mock.timers.tick(1100)
    assert.equal(editor.getCurrentToolId(), 'draw')
    pointer('pointer_up', 160, 100)
    const previous = editor.getCurrentPageShapes().filter(s => s.type === 'draw').map(s => s.id)
    pointer('pointer_down', 200, 200)
    pointer('pointer_up', 200, 200)
    t.mock.timers.tick(100)
    pointer('pointer_down', 202, 202)
    pointer('pointer_up', 202, 202)
    assert.equal(editor.getCurrentToolId(), 'draw')
    t.mock.timers.tick(1000)
    assert.equal(editor.getCurrentToolId(), 'draw')
    assert.equal(editor.getCurrentPageShapes().length, previous.length + 2, 'both taps remain ink')
    assert.ok(previous.every(id => editor.getShape(id)))
    pointer('pointer_down', 500, 300)
    t.mock.timers.tick(500)
    assert.equal(editor.getCurrentToolId(), 'eraser')
    pointer('pointer_up', 500, 300)
    assert.equal(editor.getCurrentToolId(), 'select')
    assert.equal(editor.getCurrentPageShapes().length, previous.length + 2)
    editor.setStyleForNextShapes(DefaultColorStyle, 'yellow')
    togglePencilBrowse(editor)
    assert.equal(editor.getCurrentToolId(), 'draw')
    assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
  } finally { editor.dispose() }
})

test('an unused Browse iframe eraser forwards scaled coordinates and restores remembered drawing and color on lift', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor } = setup()
  const frame = document.createElement('iframe')
  document.body.append(frame)
  Object.defineProperties(frame, { clientWidth: { value: 1000 }, clientHeight: { value: 800 } })
  frame.getBoundingClientRect = () => ({ left: 100, top: 50, width: 500, height: 400 }) as DOMRect
  const body = frame.contentDocument!.body
  frame.contentDocument!.documentElement.hasPointerCapture = () => false
  let captured = false
  body.setPointerCapture = () => { captured = true }
  body.hasPointerCapture = () => captured
  body.releasePointerCapture = () => { captured = false }
  editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
  togglePencilBrowse(editor)
  const detach = attachBrowsePencilGestures(editor, frame.contentDocument!, frame)
  try {
    penEvent(body, 'pointerdown', 200, 100)
    t.mock.timers.tick(1000)
    assert.equal(editor.getCurrentToolId(), 'eraser')
    assert.equal(editor.inputs.getCurrentScreenPoint().x, 200)
    assert.equal(editor.inputs.getCurrentScreenPoint().y, 100)
    penEvent(body, 'pointermove', 400, 100)
    penEvent(body, 'pointerup', 400, 100)
    assert.equal(editor.getCurrentToolId(), 'draw')
    assert.equal(captured, false)
    assert.equal(editor.getCurrentPageShapes().length, 0)
    assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
  } finally { detach(); frame.remove(); editor.dispose() }
})

test('Browse unused hold restores the last selected drawing tool even without a stroke in that tool', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  for (const tool of ['draw', 'highlight'] as const) {
    const { editor } = setup()
    const surface = document.createElement('div')
    surface.className = 'tl-canvas'
    document.body.append(surface)
    let captured = false
    surface.setPointerCapture = () => { captured = true }
    surface.hasPointerCapture = () => captured
    surface.releasePointerCapture = () => { captured = false }
    const detach = attachBrowsePencilGestures(editor, surface)
    try {
      // A previous hold leaves older tool/color memory behind.
      editor.setCurrentTool(tool === 'draw' ? 'highlight' : 'draw')
      editor.setStyleForNextShapes(DefaultColorStyle, 'blue')
      togglePencilBrowse(editor)
      // The toolbar's direct tool selection must supersede that old memory,
      // even if the user enters Browse before putting down a stroke.
      editor.setCurrentTool(tool)
      editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
      editor.setCurrentTool('select')
      penEvent(surface, 'pointerdown', 100, 100)
      t.mock.timers.tick(500)
      assert.equal(editor.getCurrentToolId(), 'eraser')
      penEvent(surface, 'pointerup', 100, 100)
      assert.equal(editor.getCurrentToolId(), tool)
      assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
      assert.equal(editor.getCurrentPageShapes().length, 0)
    } finally { detach(); surface.remove(); editor.dispose() }
  }
})

test('shipped default: resting the Pencil never changes the tool, in drawing tools or Browse', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  pencilHoldGestures.enabled = false
  try {
    for (const tool of ['draw', 'highlight']) {
      const { editor, pointer } = setup()
      try {
        editor.setCurrentTool(tool)
        pointer('pointer_down', 100, 100)
        t.mock.timers.tick(2000)
        assert.equal(editor.getCurrentToolId(), tool, `${tool} hold does not enter the eraser`)
        pointer('pointer_up', 100, 100)
        assert.equal(editor.getCurrentToolId(), tool, `${tool} tap does not toggle Browse`)
        assert.equal(editor.getCurrentPageShapes().length, 1, 'the resting stroke stays as ink')
      } finally { editor.dispose() }
    }
    const { editor } = setup()
    const surface = document.createElement('div')
    surface.className = 'tl-canvas'
    document.body.appendChild(surface)
    const detach = attachBrowsePencilGestures(editor, surface)
    try {
      editor.setCurrentTool('select')
      penEvent(surface, 'pointerdown', 50, 50)
      t.mock.timers.tick(2000)
      assert.equal(editor.getCurrentToolId(), 'select', 'Browse hold does not switch to the eraser')
    } finally { detach(); surface.remove(); editor.dispose() }
  } finally { pencilHoldGestures.enabled = true }
})

  // --- pen tool wheel: runs with the preference on; every test above runs with it off.
  describe('pen tool wheel', () => {
    const R = () => wheelRadius(1)
    const target = (tool: string, c = { x: 100, y: 100 }) => {
      const slot = WHEEL_TARGETS.find(slot => slot.tool === tool)!
      return { x: c.x + slot.dx * R(), y: c.y + slot.dy * R() }
    }
    // Shipped configuration: the wheel on, the old hold-to-erase gestures off.
    beforeEach(() => { setPref('pen-tool-wheel', true); pencilHoldGestures.enabled = false })
    afterEach(() => { setPref('pen-tool-wheel', false); pencilHoldGestures.enabled = true })
    // The wheel's own listeners sit on window; tldraw's pointer events are dispatched separately.
    const win = (name: string, x: number, y: number) => penEvent(window as unknown as Element, name, x, y, 'pen', 1)
    const solidHold = (t: { mock: { timers: { tick(ms: number): void } } }, pointer: (n: 'pointer_down' | 'pointer_move' | 'pointer_up', x: number, y: number, isPen?: boolean) => void) => {
      pointer('pointer_down', 100, 100)
      t.mock.timers.tick(1000)
    }

    test('six targets sit on a regular hexagon, with the tools and navigation in opposite pairs', () => {
      assert.ok(Math.abs(R() - 3 * 16 * 1.125 * 1.12) < 1e-9)
      const c = { x: 100, y: 100 }
      assert.equal(WHEEL_TARGETS.length, 6)
      for (const [i, slot] of WHEEL_TARGETS.entries()) {
        assert.equal(wheelTargetAt(c, target(slot.tool), R()), slot.tool)
        const next = WHEEL_TARGETS[(i + 1) % 6]
        assert.ok(Math.abs(Math.hypot(slot.dx - next.dx, slot.dy - next.dy) - 1) < 1e-9)
      }
      for (const [a, b] of [['eraser', 'select'], ['highlight', 'draw'], ['next', 'prev']]) {
        assert.ok(Math.abs(target(a).x + target(b).x - 200) < 1e-9)
        assert.ok(Math.abs(target(a).y + target(b).y - 200) < 1e-9)
      }
      assert.equal(wheelTargetAt(c, c, R()), null, 'the middle selects nothing')
      assert.equal(wheelTargetAt(c, { x: 400, y: 400 }, R()), null, 'outside selects nothing')
      assert.equal(penToolWheel.bandOpacity, 0.12, 'band is lightened to 0.12')
    })

    test('holes carry the slider\'s icons: pen and highlighter in the active color, eraser and Browse bare', () => {
      for (const [id, hex] of [['yellow', '#ffc940'], ['light-red', '#dc2626'], ['violet', '#c77cff']]) {
        for (const tool of ['draw', 'highlight'] as const) assert.equal(wheelIcon(tool, id).fill, hex, `${tool} is filled with ${id}`)
        for (const tool of ['eraser', 'select'] as const) {
          assert.equal(wheelIcon(tool, id).fill, null, `${tool} has no color and no ring: the hole's rim is its ring`)
          assert.deepEqual(wheelIcon(tool, id), wheelIcon(tool, 'violet'), `${tool} ignores the active color`)
        }
      }
      assert.match(wheelIcon('eraser', 'yellow').maskUrl, /#tool-eraser$/)
      assert.match(wheelIcon('draw', 'yellow').maskUrl, /#tool-pencil$/)
      assert.match(wheelIcon('highlight', 'yellow').maskUrl, /#tool-highlight$/)
    })

    test('zoomed out, the circle keeps a minimum radius and its six targets stay apart', () => {
      assert.equal(wheelRadius(0.4), penToolWheel.minRadiusPx, 'three widths at zoom 0.4 would be ~24 px')
      assert.ok(Math.abs(wheelRadius(1) - 3 * 16 * 1.125 * 1.12) < 1e-9, 'at zoom 1 the spec value is unchanged')
      const r = wheelRadius(0.4)
      const hit = r * penToolWheel.targetRadiusRatio
      const centers = WHEEL_TARGETS.map(t => ({ tool: t.tool, x: 100 + t.dx * r, y: 100 + t.dy * r }))
      for (const a of centers) {
        assert.equal(wheelTargetAt({ x: 100, y: 100 }, a, r), a.tool)
        for (const b of centers) if (a !== b) assert.ok(Math.hypot(a.x - b.x, a.y - b.y) > 2 * hit, `${a.tool} and ${b.tool} hit areas stay apart`)
      }
    })

    test('ghost at 500 ms, solid at 1000 ms; ink is removed only when it solidifies', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor, pointer } = setup()
      try {
        editor.setCurrentTool('draw')
        pointer('pointer_down', 100, 100)
        assert.equal(editor.getCurrentPageShapes().length, 1, 'ink starts at pen-down')
        t.mock.timers.tick(499)
        assert.equal(penToolWheelView.get(), null)
        t.mock.timers.tick(1)
        assert.equal(penToolWheelView.get()?.phase, 'ghost')
        assert.equal(editor.getCurrentPageShapes().length, 1, 'the ghost does not touch the stroke')
        t.mock.timers.tick(499)
        assert.equal(penToolWheelView.get()?.phase, 'ghost')
        t.mock.timers.tick(1)
        assert.equal(penToolWheelView.get()?.phase, 'solid')
        assert.equal(editor.getCurrentPageShapes().length, 0, 'no stray dot or stroke remains')
        win('pointerup', 100, 100)
        pointer('pointer_up', 100, 100)
        assert.equal(editor.getCurrentToolId(), 'draw', 'releasing in the middle selects nothing')
        assert.equal(editor.getCurrentPageShapes().length, 0)
      } finally { editor.dispose() }
    })

    test('releasing on a target selects that tool, from drawing tools and highlighter alike', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      for (const from of ['draw', 'highlight', 'eraser']) {
        for (const tool of ['eraser', 'highlight', 'select', 'draw']) {
          const { x, y } = target(tool)
          const { editor, pointer } = setup()
          try {
            editor.setCurrentTool(from)
            solidHold(t, pointer)
            assert.equal(penToolWheelView.get()?.current, from, 'the dot marks the current tool')
            win('pointermove', x, y)
            assert.equal(penToolWheelView.get()?.hover, tool)
            win('pointerup', x, y)
            pointer('pointer_up', x, y)
            assert.equal(editor.getCurrentToolId(), tool, `${from} -> ${tool}`)
          } finally { editor.dispose() }
        }
      }
    })

    test('navigation steps fragments at the circle and slides past it, retaining a clicker at release', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      for (const direction of [-1, 1]) for (const hard of [false, true]) for (const active of [false, true]) {
        const { editor, pointer } = setup()
        const calls: unknown[] = []
        const record = (event: Event) => calls.push((event as CustomEvent).detail)
        window.addEventListener(DECK_STEP_EVENT, record)
        keepDeckPresentation(editor, 'shape:deck')
        setDeckNavActive('shape:deck', active)
        try {
          editor.setCurrentTool('draw')
          solidHold(t, pointer)
          const x = 100 + direction * R() * (hard ? 1.5 : 1)
          const step = `${hard ? 'slide-' : ''}${direction < 0 ? 'prev' : 'next'}`
          win('pointermove', x, 100)
          assert.equal(penToolWheelView.get()?.step, active ? step : null)
          win('pointerup', x, 100)
          pointer('pointer_up', x, 100)
          assert.deepEqual(calls, active ? [{ shapeId: 'shape:deck', step }] : [], 'inactive navigator is the positive control')
          assert.deepEqual(penWheelClicker.get(), active ? { x, y: 100, shapeId: 'shape:deck', step } : null)
          assert.equal(editor.getCurrentToolId(), 'draw')
          assert.equal(editor.getCurrentPageShapes().length, 0)
        } finally {
          window.removeEventListener(DECK_STEP_EVENT, record)
          setDeckNavActive('shape:deck', false)
          penWheelClicker.set(null)
          editor.dispose()
        }
      }
    })

    test('a solid hold stops the page under the pen selecting text, and gives it back at lift', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor } = setup()
      const root = document.documentElement
      root.style.userSelect = 'text'
      const toScreen = (e: PointerEvent) => ({ x: e.clientX, y: e.clientY })
      try {
        beginPenToolWheel(editor, { pointerId: 1, start: { x: 100, y: 100 }, sources: [document], toScreen })
        t.mock.timers.tick(999)
        assert.equal(root.style.userSelect, 'text', 'before it solidifies the page is untouched')
        t.mock.timers.tick(1)
        assert.equal(root.style.userSelect, 'none')
        penEvent(document as unknown as Element, 'pointerup', 100, 100, 'pen', 1)
        assert.equal(root.style.userSelect, 'text', 'restored at lift')
        // A hold that moves before solidifying never touches it.
        beginPenToolWheel(editor, { pointerId: 1, start: { x: 100, y: 100 }, sources: [document], toScreen })
        penEvent(document as unknown as Element, 'pointermove', 140, 100, 'pen', 1)
        t.mock.timers.tick(1000)
        assert.equal(root.style.userSelect, 'text')
      } finally { root.style.userSelect = ''; editor.dispose() }
    })

    test('a tap elsewhere keeps the ghost clicker set; the next wheel step replaces it', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor, pointer } = setup()
      keepDeckPresentation(editor, 'shape:deck')
      setDeckNavActive('shape:deck', true)
      try {
        editor.setCurrentTool('draw')
        solidHold(t, pointer)
        win('pointermove', 100 + R(), 100)
        win('pointerup', 100 + R(), 100)
        pointer('pointer_up', 100 + R(), 100)
        const left = penWheelClicker.get()
        assert.deepEqual(left, { x: 100 + R(), y: 100, shapeId: 'shape:deck', step: 'next' })
        // A quick pen tap elsewhere: it starts a hold that never solidifies.
        pointer('pointer_down', 300, 300)
        t.mock.timers.tick(100)
        win('pointerup', 300, 300)
        pointer('pointer_up', 300, 300)
        assert.equal(penWheelClicker.get(), left, 'the ghost set stays through a tap elsewhere')
        // Positive control: a new wheel step moves it to the new lift point.
        solidHold(t, pointer)
        win('pointermove', 100 - 1.5 * R(), 100)
        win('pointerup', 100 - 1.5 * R(), 100)
        pointer('pointer_up', 100 - 1.5 * R(), 100)
        assert.deepEqual(penWheelClicker.get(), { x: 100 - 1.5 * R(), y: 100, shapeId: 'shape:deck', step: 'slide-prev' })
      } finally {
        setDeckNavActive('shape:deck', false)
        penWheelClicker.set(null)
        editor.dispose()
      }
    })

    test('an eraser hold opens the wheel without deleting the mark underneath', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor, pointer } = setup()
      try {
        pointer('pointer_down', 100, 100)
        pointer('pointer_move', 120, 100)
        pointer('pointer_up', 120, 100)
        const before = editor.getCurrentPageShapes()
        editor.setCurrentTool('eraser')
        solidHold(t, pointer)
        assert.equal(penToolWheelView.get()?.phase, 'solid')
        win('pointerup', 100, 100)
        pointer('pointer_up', 100, 100)
        assert.deepEqual(editor.getCurrentPageShapes(), before)
      } finally { editor.dispose() }
    })

    test('release outside the circle selects nothing', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor, pointer } = setup()
      try {
        editor.setCurrentTool('highlight')
        solidHold(t, pointer)
        win('pointermove', 400, 400)
        win('pointerup', 400, 400)
        pointer('pointer_up', 400, 400)
        assert.equal(editor.getCurrentToolId(), 'highlight')
        assert.equal(editor.getCurrentPageShapes().length, 0)
      } finally { editor.dispose() }
    })

    test('moving before one second dissipates it and leaves the stroke exactly as drawn', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const draw = (hold: boolean) => {
        const { editor, pointer } = setup()
        try {
          editor.setCurrentTool('draw')
          pointer('pointer_down', 100, 100)
          if (hold) t.mock.timers.tick(700)
          win('pointermove', 130, 100)
          pointer('pointer_move', 130, 100)
          if (hold) t.mock.timers.tick(2000)
          pointer('pointer_move', 160, 100)
          win('pointerup', 160, 100)
          pointer('pointer_up', 160, 100)
          assert.equal(editor.getCurrentToolId(), 'draw')
          const [shape] = editor.getCurrentPageShapes()
          return { count: editor.getCurrentPageShapes().length, segments: JSON.stringify((shape.props as { segments: unknown }).segments) }
        } finally { editor.dispose() }
      }
      const control = draw(false)
      const held = draw(true)
      assert.equal(held.count, 1)
      assert.deepEqual(held, control)
      assert.equal(penToolWheelView.get()?.phase === 'ghost' || penToolWheelView.get()?.phase === 'solid', false)
    })

    test('finger and mouse never open it', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor, pointer } = setup()
      try {
        editor.setCurrentTool('draw')
        pointer('pointer_down', 100, 100, false)
        t.mock.timers.tick(3000)
        assert.equal(penToolWheelView.get(), null)
        pointer('pointer_up', 100, 100, false)
      } finally { editor.dispose() }
      const browse = setup()
      const surface = document.createElement('div')
      surface.className = 'tl-canvas'
      document.body.append(surface)
      browse.editor.setCurrentTool('select')
      const detach = attachBrowsePencilGestures(browse.editor, surface)
      try {
        penEvent(surface, 'pointerdown', 100, 100, 'touch')
        penEvent(surface, 'pointerdown', 100, 100, 'mouse')
        t.mock.timers.tick(3000)
        assert.equal(penToolWheelView.get(), null)
      } finally { detach(); surface.remove(); browse.editor.dispose() }
    })

    test('the preference switches it off entirely', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      setPref('pen-tool-wheel', false)
      const { editor, pointer } = setup()
      try {
        editor.setCurrentTool('draw')
        pointer('pointer_down', 100, 100)
        t.mock.timers.tick(3000)
        assert.equal(penToolWheelView.get(), null)
        assert.equal(editor.getCurrentPageShapes().length, 1, 'with it off, a held pen keeps its ink')
        pointer('pointer_up', 100, 100)
      } finally { setPref('pen-tool-wheel', true); editor.dispose() }
    })

    test('in Browse the pen hold opens it, a target selects, and a move first leaves Browse alone', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor } = setup()
      const surface = document.createElement('div')
      surface.className = 'tl-canvas'
      document.body.append(surface)
      editor.setCurrentTool('select')
      const detach = attachBrowsePencilGestures(editor, surface)
      try {
        penEvent(surface, 'pointerdown', 50, 50)
        t.mock.timers.tick(500)
        assert.equal(penToolWheelView.get()?.phase, 'ghost')
        penEvent(surface, 'pointermove', 80, 50)
        assert.equal(editor.getCurrentToolId(), 'select')
        penEvent(surface, 'pointerup', 80, 50)
        penEvent(surface, 'pointerdown', 50, 50)
        t.mock.timers.tick(1000)
        assert.equal(penToolWheelView.get()?.phase, 'solid')
        assert.equal(penToolWheelView.get()?.current, 'select')
        const p = target('draw', { x: 50, y: 50 })
        penEvent(surface, 'pointermove', p.x, p.y)
        penEvent(surface, 'pointerup', p.x, p.y)
        assert.equal(editor.getCurrentToolId(), 'draw')
      } finally { detach(); surface.remove(); editor.dispose() }
    })
    // A point in the color wheel centered at c, on the segment of `colorId`, at 0.65 of the radius.
    const onColor = (c: { x: number; y: number }, colorId: string, rotation = 0) => {
      const angle = rotation + WHEEL_COLORS.findIndex(s => s.id === colorId) * 2 * Math.PI / WHEEL_COLORS.length
      return { x: c.x + 0.65 * R() * Math.sin(angle), y: c.y - 0.65 * R() * Math.cos(angle) }
    }

    test('the color wheel is the slider\'s nine colors as discrete segments, clockwise from 12', () => {
      assert.deepEqual(WHEEL_COLORS.map(s => s.id), ['black', 'light-red', 'orange', 'yellow', 'grey', 'light-violet', 'light-blue', 'light-green', 'violet'])
      const c = { x: 100, y: 100 }
      for (const slot of WHEEL_COLORS) assert.equal(wheelColorAt(c, onColor(c, slot.id), R()), slot.id)
      assert.equal(wheelColorAt(c, { x: 100, y: 100 - 0.65 * R() }, R()), 'black', '12 o\'clock is the first color')
      assert.equal(wheelColorAt(c, c, R()), null, 'the middle keeps the current color')
      assert.equal(wheelColorAt(c, { x: 100, y: 100 - 1.2 * R() }, R()), null, 'outside the wheel keeps the current color')
    })

    test('reaching a drawing tool keeps the original circle; a second turn commits tool and color', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      for (const [from, tool] of [['highlight', 'draw'], ['draw', 'highlight']] as const) {
        const { editor, pointer } = setup()
        try {
          editor.setStyleForNextShapes(DefaultColorStyle, 'yellow')
          editor.setCurrentTool(from)
          solidHold(t, pointer)
          // The pen enters the target's hit area at its near edge, then finishes the stroke onto the dot.
          const reach = target(tool)
          const edge = { x: 100 + (reach.x - 100) * 0.65, y: 100 + (reach.y - 100) * 0.65 }
          win('pointermove', edge.x, edge.y)
          const view = penToolWheelView.get()!
          assert.equal(view.phase, 'colors')
          assert.equal(view.colorTool, tool)
          assert.deepEqual({ x: view.x, y: view.y }, { x: 100, y: 100 }, 'the circle never moves from the original hold')
          assert.equal(view.color, 'yellow')
          assert.equal(view.colorHover, 'yellow', 'entering preserves the current color')
          win('pointermove', reach.x, reach.y)
          assert.ok([null, 'yellow'].includes(penToolWheelView.get()?.colorHover ?? null), 'finishing the stroke onto the dot keeps its color')
          const p = onColor({ x: 100, y: 100 }, 'light-blue', view.colorRotation)
          win('pointermove', p.x, p.y)
          assert.equal(penToolWheelView.get()?.colorHover, 'light-blue')
          // The tool's own target position no longer selects anything: the pen is the color wheel's.
          assert.equal(editor.getCurrentToolId(), from, 'nothing changes before lift')
          assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'yellow')
          win('pointerup', p.x, p.y)
          pointer('pointer_up', p.x, p.y)
          assert.equal(editor.getCurrentToolId(), tool)
          assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'light-blue')
          assert.equal(editor.getCurrentPageShapes().length, 0)
        } finally { editor.dispose() }
      }
    })

    test('lifting in the middle or outside the color wheel takes the tool and keeps its color', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      for (const lift of ['middle', 'outside'] as const) {
        const { editor, pointer } = setup()
        try {
          editor.setCurrentTool('select')
          editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
          editor.setCurrentTool('draw')
          solidHold(t, pointer)
          const reach = target('highlight')
          win('pointermove', reach.x, reach.y)
          const p = onColor({ x: 100, y: 100 }, 'orange', penToolWheelView.get()?.colorRotation)
          win('pointermove', p.x, p.y)
          const end = lift === 'middle' ? { x: 100, y: 100 } : { x: 100 + 2 * R(), y: 100 }
          win('pointermove', end.x, end.y)
          assert.equal(penToolWheelView.get()?.colorHover, null)
          win('pointerup', end.x, end.y)
          pointer('pointer_up', end.x, end.y)
          assert.equal(editor.getCurrentToolId(), 'highlight', `${lift}: the highlighter was chosen`)
          assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet', `${lift}: the color is unchanged`)
        } finally { editor.dispose() }
      }
    })

    test('in Browse, over the canvas, the color wheel picks the pen and its color', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor } = setup()
      const surface = document.createElement('div')
      surface.className = 'tl-canvas'
      document.body.append(surface)
      editor.setCurrentTool('select')
      const detach = attachBrowsePencilGestures(editor, surface)
      try {
        penEvent(surface, 'pointerdown', 200, 200)
        t.mock.timers.tick(1000)
        const reach = target('draw', { x: 200, y: 200 })
        penEvent(surface, 'pointermove', reach.x, reach.y)
        assert.equal(penToolWheelView.get()?.phase, 'colors')
        const p = onColor({ x: 200, y: 200 }, 'light-green', penToolWheelView.get()?.colorRotation)
        penEvent(surface, 'pointermove', p.x, p.y)
        penEvent(surface, 'pointerup', p.x, p.y)
        assert.equal(editor.getCurrentToolId(), 'draw')
        assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'light-green')
      } finally { detach(); surface.remove(); editor.dispose() }
    })

    test('opens and selects cleanly from every active tool without leaving provisional shapes', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const allTools = ['select', 'draw', 'highlight', 'eraser', 'hand', 'text-select', 'note', 'arrow', 'geo', 'laser', 'line', 'frame'] as const
      for (const from of allTools) {
        for (const to of ['draw', 'highlight', 'eraser', 'select'] as const) {
          const { editor, pointer } = setup()
          try {
            editor.setCurrentTool(from)
            solidHold(t, pointer)
            assert.equal(penToolWheelView.get()?.phase, 'solid', `${from}: wheel solidifies`)
            assert.equal(editor.getCurrentPageShapes().length, 0, `${from}: no provisional shape remains on solid`)
            const p = target(to)
            win('pointermove', p.x, p.y)
            assert.equal(penToolWheelView.get()?.hover, to, `${from} -> ${to}: hover tracks target`)
            win('pointerup', p.x, p.y)
            pointer('pointer_up', p.x, p.y)
            assert.equal(editor.getCurrentToolId(), to, `${from} -> ${to}: tool selected on lift`)
            assert.equal(editor.getCurrentPageShapes().length, 0, `${from} -> ${to}: no stray shape after lift`)
          } finally { editor.dispose() }
        }
      }
    })

    test('drawing and eraser holds survive internal pointer capture transfer and 12px wobble', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor, pointer } = setup()
      const container = editor.getContainer()
      const overlay = document.createElement('div')
      container.appendChild(overlay)
      let containerCaptured = false
      container.hasPointerCapture = (id: number) => containerCaptured && id === 1
      try {
        // 1. Drawing hold survives internal lostpointercapture from child overlay to container.
        for (const tool of ['draw', 'highlight'] as const) {
          editor.setCurrentTool(tool)
          containerCaptured = true
          pointer('pointer_down', 100, 100)
          penEvent(overlay, 'lostpointercapture', 100, 100, 'pen', 1)
          t.mock.timers.tick(1000)
          assert.equal(penToolWheelView.get()?.phase, 'solid', `${tool}: internal capture transfer preserves wheel`)
          const p = target('select')
          win('pointermove', p.x, p.y)
          win('pointerup', p.x, p.y)
          pointer('pointer_up', p.x, p.y)
          assert.equal(editor.getCurrentToolId(), 'select')
          assert.equal(editor.getCurrentPageShapes().length, 0)
        }
        // 2. Eraser hold accepts up to 12px wobble without entering scribble erasing or deleting a mark.
        editor.setCurrentTool('draw')
        pointer('pointer_down', 90, 100)
        pointer('pointer_move', 130, 100)
        pointer('pointer_up', 130, 100)
        assert.equal(editor.getCurrentPageShapes().length, 1, 'positive control mark exists')
        editor.setCurrentTool('eraser')
        pointer('pointer_down', 100, 100)
        pointer('pointer_move', 108, 100)
        win('pointermove', 108, 100)
        t.mock.timers.tick(1000)
        assert.equal(penToolWheelView.get()?.phase, 'solid', '8px wobble in eraser still opens the wheel')
        const p = target('highlight')
        win('pointermove', p.x, p.y)
        win('pointerup', p.x, p.y)
        pointer('pointer_up', p.x, p.y)
        assert.equal(editor.getCurrentToolId(), 'highlight')
        assert.equal(editor.getCurrentPageShapes().length, 1, 'the mark underneath was not erased')
      } finally {
        container.hasPointerCapture = () => false
        overlay.remove()
        editor.dispose()
      }
    })

    test('over a slide iframe, solid hold suppresses userSelect and tracks across the iframe edge', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      for (const startTool of ['select', 'text-select'] as const) {
        const { editor } = setup()
        const host = document.createElement('div')
        const frame = document.createElement('iframe')
        host.append(frame)
        document.body.append(host)
        Object.defineProperties(frame, { clientWidth: { value: 500 }, clientHeight: { value: 400 } })
        frame.getBoundingClientRect = () => ({ left: 50, top: 40, width: 500, height: 400 }) as DOMRect
        const doc = frame.contentDocument!
        const htmlStyle = doc.documentElement.style as CSSStyleDeclaration & { webkitUserSelect?: string }
        htmlStyle.userSelect = 'text'
        htmlStyle.webkitUserSelect = 'text'
        editor.setCurrentTool(startTool)
        const detach = attachBrowsePencilGestures(editor, doc, frame)
        try {
          // Quick tap < 1000ms leaves userSelect untouched.
          penEvent(doc.body, 'pointerdown', 100, 100)
          t.mock.timers.tick(400)
          assert.equal(htmlStyle.userSelect, 'text', 'userSelect untouched before solid')
          penEvent(doc.body, 'pointerup', 100, 100)

          // Solid hold at (100, 100) inside iframe => screen (150, 140).
          penEvent(doc.body, 'pointerdown', 100, 100)
          t.mock.timers.tick(1000)
          assert.equal(penToolWheelView.get()?.phase, 'solid', `${startTool}: wheel opens over iframe`)
          assert.equal(htmlStyle.userSelect, 'none', `${startTool}: userSelect suppressed on solid`)
          assert.equal(htmlStyle.webkitUserSelect, 'none', `${startTool}: webkitUserSelect suppressed on solid`)

          // Drag across the iframe boundary onto the parent window and release on eraser.
          const p = target('eraser', { x: 150, y: 140 })
          penEvent(window as unknown as Element, 'pointermove', p.x, p.y)
          assert.equal(penToolWheelView.get()?.hover, 'eraser', `${startTool}: tracks on parent window`)
          penEvent(window as unknown as Element, 'pointerup', p.x, p.y)
          assert.equal(editor.getCurrentToolId(), 'eraser', `${startTool}: selects tool on parent window lift`)
          assert.equal(htmlStyle.userSelect, 'text', `${startTool}: userSelect restored after lift`)
          assert.equal(htmlStyle.webkitUserSelect, 'text', `${startTool}: webkitUserSelect restored after lift`)
        } finally { detach(); host.remove(); editor.dispose() }
      }
    })

    test('brushing a drawing tool without turning to another color still allows sliding onto another tool hole', t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
      const { editor, pointer } = setup()
      try {
        editor.setCurrentTool('draw')
        solidHold(t, pointer)
        const drawTarget = target('draw')
        win('pointermove', drawTarget.x, drawTarget.y)
        assert.equal(penToolWheelView.get()?.phase, 'colors')
        const selectTarget = target('select')
        win('pointermove', selectTarget.x, selectTarget.y)
        assert.equal(penToolWheelView.get()?.phase, 'solid')
        assert.equal(penToolWheelView.get()?.hover, 'select')
        win('pointerup', selectTarget.x, selectTarget.y)
        pointer('pointer_up', selectTarget.x, selectTarget.y)
        assert.equal(editor.getCurrentToolId(), 'select')
      } finally { editor.dispose() }
    })
  })
})
