// A press on a slide or document page ends editing a shape, as a press on the
// canvas does. The press lands in the document's iframe, so tldraw never sees
// it; the iframe's bridge reports it as `tlda-pointerdown`. Skip on
// conditioning-nov12, 2026-11-17: a sticky stayed in editing however often he
// clicked the slide beside it.
import assert from 'node:assert/strict'
import test, { after } from 'node:test'

after(() => { setImmediate(() => process.exit(process.exitCode || 0)) })

test('a press in a document iframe ends editing; a press in the edited shape does not', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="canvas" style="width:800px;height:600px"></div><iframe id="slide"></iframe>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, Node: dom.window.Node, Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
  })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  const td = await import('tldraw')
  const { endEditingOnFramePointerDown } = await import('../src/outside-pointerdown.ts')
  const doc = dom.window.document
  const editor = new td.Editor({
    store: td.createTLStore({ shapeUtils: td.defaultShapeUtils, bindingUtils: td.defaultBindingUtils }),
    shapeUtils: td.defaultShapeUtils,
    bindingUtils: td.defaultBindingUtils,
    tools: td.defaultTools,
    getContainer: () => doc.getElementById('canvas')!,
  })
  const stop = endEditingOnFramePointerDown(editor)
  const id = td.createShapeId('note')
  const edit = () => {
    editor.createShape({ id, type: 'geo', x: 0, y: 0, props: { w: 200, h: 200 } })
    editor.select(id)
    editor.setEditingShape(id)
    editor.setCurrentTool('select.editing_shape')
    assert.equal(editor.getEditingShapeId(), id)
  }
  const pressIn = (frame: HTMLIFrameElement) => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'tlda-pointerdown' }, source: frame.contentWindow }))
  try {
    edit()
    pressIn(doc.getElementById('slide') as HTMLIFrameElement)
    assert.equal(editor.getEditingShapeId(), null, 'a press on the slide ends editing')
    assert.equal(editor.getPath(), 'select.idle')
    assert.deepEqual(editor.getSelectedShapeIds(), [], 'and leaves the shape deselected, as a canvas press does')

    // A shape whose own content is an iframe keeps editing on a press inside it.
    editor.deleteShape(id)
    edit()
    const own = doc.createElement('div')
    own.id = id
    const inner = doc.createElement('iframe')
    own.appendChild(inner)
    doc.body.appendChild(own)
    pressIn(inner)
    assert.equal(editor.getEditingShapeId(), id, 'a press inside the edited shape keeps editing')

    // With nothing being edited a press changes nothing.
    editor.setCurrentTool('select.idle')
    editor.select(id)
    pressIn(doc.getElementById('slide') as HTMLIFrameElement)
    assert.deepEqual(editor.getSelectedShapeIds(), [id], 'a press with nothing in editing leaves the selection alone')

    stop()
    edit()
    pressIn(doc.getElementById('slide') as HTMLIFrameElement)
    assert.equal(editor.getEditingShapeId(), id, 'nothing listens once stopped')
  } finally {
    stop()
    editor.dispose()
    dom.window.close()
  }
})

test('the document canvas installs it for its editor and removes it on teardown', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../src/SvgDocument.tsx', import.meta.url), 'utf8')
  assert.match(source, /const cleanupFrameClickOff = endEditingOnFramePointerDown\(editor\)/)
  assert.match(source, /cleanupFrameClickOff\(\)/)
})
