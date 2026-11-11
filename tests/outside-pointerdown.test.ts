// A popup closes on a press anywhere outside it: on the canvas even when
// another capture listener on `document` stops propagation (tldraw does), and
// inside a document iframe, which reports the press as `tlda-pointerdown`.
// app-qc-reviewer, testing 2026-11-11: a press on the slide or the lower
// canvas left the build list open.
import assert from 'node:assert/strict'
import test from 'node:test'

test('presses outside close; presses inside do not', async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="popup"><button id="in">x</button></div><div id="canvas"></div><iframe id="slide"></iframe>', { url: 'https://tlda.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Node: dom.window.Node })
  const { onOutsidePointerDown, within } = await import('../src/outside-pointerdown.ts')
  const doc = dom.window.document
  let closes = 0
  const stop = onOutsidePointerDown(within(doc.getElementById('popup')), () => { closes++ })
  const press = (el: Element) => el.dispatchEvent(new dom.window.Event('pointerdown', { bubbles: true }))

  // Another capture listener on document stops everything after it, as tldraw's does.
  doc.addEventListener('pointerdown', event => event.stopImmediatePropagation(), true)

  press(doc.getElementById('in')!)
  assert.equal(closes, 0, 'a press inside the popup keeps it open')
  press(doc.getElementById('canvas')!)
  assert.equal(closes, 1, 'a press on the canvas closes it, past the document listener')

  const frame = doc.getElementById('slide') as HTMLIFrameElement
  dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'tlda-pointerdown' }, source: frame.contentWindow }))
  assert.equal(closes, 2, 'a press inside the slide iframe closes it')

  stop()
  press(doc.getElementById('canvas')!)
  assert.equal(closes, 2, 'nothing listens once it is closed')
})
