import assert from 'node:assert/strict'
import test, { after, describe } from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body><div id="editor"></div></body>', { pretendToBeVisual: true, url: 'https://example.test' })
for (const key of ['window', 'document', 'localStorage', 'sessionStorage', 'location', 'navigator', 'Element', 'HTMLElement', 'HTMLCanvasElement', 'Node', 'DOMParser', 'XMLSerializer', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
}
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
Object.defineProperty(document, 'fonts', { value: { add() {}, delete() {}, check: () => true, ready: Promise.resolve() } })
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

const { Editor, createTLStore, defaultShapeUtils, defaultBindingUtils, defaultTools, defaultShapeTools, DefaultColorStyle, Vec } = await import('tldraw')
const { PenTool } = await import('../src/tools/PenTool/PenTool')
const { RibbonHighlightTool } = await import('../src/tools/RibbonHighlightTool')
const { RibbonEraserTool } = await import('../src/tools/RibbonEraserTool')
const { togglePencilBrowse } = await import('../src/tools/pencilGestures')
const { pickButtonHighlightSlot } = await import('../src/highlighterSlots')
const { attachBrowsePencilGestures } = await import('../src/tools/browsePencilGestures')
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
      ? [...[...defaultTools, ...defaultShapeTools].filter(tool => !['draw', 'highlight', 'eraser'].includes(tool.id)), PenTool, RibbonHighlightTool, RibbonEraserTool]
      : [...defaultTools, ...defaultShapeTools],
    getContainer: () => container, initialState: 'draw',
  })
  const pointer = (name: 'pointer_down' | 'pointer_move' | 'pointer_up', x: number, y: number, isPen = true) => {
    editor.dispatch({ type: 'pointer', name, target: 'canvas', point: new Vec(x, y, 0.5), pointerId: 1, button: 0, isPen, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false })
    editor.dispatch({ type: 'misc', name: 'tick', elapsed: 16 })
  }
  return { editor, pointer }
}

test('corner rows select the same color, with pen above highlighter', () => {
  const rect = { left: 900, top: 700, bottom: 727 }
  assert.deepEqual(pickButtonHighlightSlot(880, 710, rect, [1, 2, 3], 4), { index: 3, pen: false })
  assert.deepEqual(pickButtonHighlightSlot(880, 680, rect, [1, 2, 3], 4), { index: 3, pen: true })
  assert.deepEqual(pickButtonHighlightSlot(850, 680, rect, [1, 2, 3], 4), { index: 2, pen: true })
  assert.deepEqual(pickButtonHighlightSlot(914, 680, rect, [1, 2, 3], 4), { index: 4, pen: true })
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
    t.mock.timers.tick(999)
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

test('browse surface double-tap survives normal capture release and leaves native controls and fingers alone', t => {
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
    assert.equal(editor.getCurrentToolId(), 'draw')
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
      t.mock.timers.tick(500)
      penEvent(surface, 'pointercancel', 100, 100, 'touch', 3)
      t.mock.timers.tick(500)
      assert.equal(editor.getCurrentToolId(), 'eraser', 'finger cancellation preserves the Pencil hold timer')
      assert.equal(captured.has(2), true)
      penEvent(surface, 'pointercancel', 100, 100, 'touch', 3)
      assert.equal(editor.getCurrentToolId(), 'eraser', 'finger cancellation preserves the temporary eraser')
      assert.equal(captured.has(2), true)
      penEvent(surface, 'pointermove', 140, 100, 'pen', 2)
      editor.dispatch({ type: 'misc', name: 'tick', elapsed: 16 })
      assert.equal(editor.inputs.getCurrentScreenPoint().x, 140, 'the original Pencil still drives the same stroke')
      penEvent(surface, ending, 140, 100, 'pen', 2)
      assert.equal(editor.getCurrentToolId(), 'select', `the Pencil's own ${ending} restores browse`)
      assert.equal(captured.has(2), false)
    }
    penEvent(surface, 'pointerdown', 100, 100, 'pen', 2)
    t.mock.timers.tick(500)
    penEvent(surface, 'pointercancel', 100, 100, 'pen', 2)
    t.mock.timers.tick(500)
    assert.equal(editor.getCurrentToolId(), 'select', 'the Pencil cancellation clears its own pending hold')
    assert.equal(captured.has(2), false)
  } finally { detach(); surface.remove(); editor.dispose() }
})

test('entering the browse iframe preserves the first tap and hold, while leaving the app cancels', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  let appFocused = true
  t.mock.method(document, 'hasFocus', () => appFocused)
  const { editor } = setup()
  const frame = document.createElement('iframe')
  document.body.append(frame)
  Object.defineProperties(frame, { clientWidth: { value: 1000 }, clientHeight: { value: 800 } })
  frame.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800 }) as DOMRect
  const body = frame.contentDocument!.body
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
    assert.equal(editor.getCurrentToolId(), 'draw', 'the first pair entering the iframe restores drawing')
    assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
    togglePencilBrowse(editor)
    penEvent(body, 'pointerdown', 100, 100)
    window.dispatchEvent(new dom.window.Event('blur'))
    t.mock.timers.tick(1000)
    assert.equal(editor.getCurrentToolId(), 'eraser', 'iframe focus does not cancel the pending hold')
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

test('moving ink cancels hold; a later tap pair removes only its own dots and toggles browse', t => {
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
    assert.equal(editor.getCurrentToolId(), 'select')
    t.mock.timers.tick(1000)
    assert.equal(editor.getCurrentToolId(), 'select', 'native delayed click classification cannot switch the tool back')
    assert.deepEqual(editor.getCurrentPageShapes().filter(s => s.type === 'draw').map(s => s.id), previous)
    assert.equal(editor.getCurrentPageShapes().length, previous.length)
    editor.setStyleForNextShapes(DefaultColorStyle, 'yellow')
    togglePencilBrowse(editor)
    assert.equal(editor.getCurrentToolId(), 'draw')
    assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
  } finally { editor.dispose() }
})

test('browse iframe hold forwards coordinates through its scale and double-tap restores drawing', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const { editor } = setup()
  const frame = document.createElement('iframe')
  document.body.append(frame)
  Object.defineProperties(frame, { clientWidth: { value: 1000 }, clientHeight: { value: 800 } })
  frame.getBoundingClientRect = () => ({ left: 100, top: 50, width: 500, height: 400 }) as DOMRect
  const body = frame.contentDocument!.body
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
    assert.equal(editor.getCurrentToolId(), 'select')
    assert.equal(captured, false)
    assert.equal(editor.getCurrentPageShapes().length, 0)
    penEvent(body, 'pointerdown', 200, 100)
    penEvent(body, 'pointerup', 200, 100)
    t.mock.timers.tick(100)
    penEvent(body, 'pointerdown', 202, 102)
    penEvent(body, 'pointerup', 202, 102)
    assert.equal(editor.getCurrentToolId(), 'draw')
    assert.equal(editor.getInstanceState().stylesForNextShape['tldraw:color'], 'violet')
  } finally { detach(); frame.remove(); editor.dispose() }
})
})
