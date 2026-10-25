import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { focusNowAndAfterEvent } from '../src/focusAfterEvent'
import { refuseInputWhileLoading } from '../src/lazyModule'

// A math note created by a pointerdown enters editing inside that event; the
// browser's default action then focuses tldraw's container. Focus requested
// during the event must therefore be applied again once the event is over.

function page() {
  const dom = new JSDOM('<!doctype html><div id="container" class="tl-container" tabindex="0"></div><div id="note" tabindex="-1"></div><input id="field">', { url: 'https://tlda.test/', pretendToBeVisual: true })
  const doc = dom.window.document
  return { win: dom.window as unknown as Window, doc, container: doc.getElementById('container')!, note: doc.getElementById('note')!, field: doc.getElementById('field')! }
}
const nextFrame = (win: Window) => new Promise<void>(resolve => win.requestAnimationFrame(() => resolve()))

test("focus taken by the creating event's default action is given back on the next frame", async () => {
  const { win, doc, container, note } = page()
  focusNowAndAfterEvent(() => note.focus(), () => doc.activeElement === note, win)
  container.focus() // the default action of the pointerdown that created the note
  assert.equal(doc.activeElement, container)
  await nextFrame(win)
  await nextFrame(win)
  assert.equal(doc.activeElement, note)
})

test('focus that was kept is not requested again', async () => {
  const { win, doc, note } = page()
  let calls = 0
  focusNowAndAfterEvent(() => { calls += 1; note.focus() }, () => doc.activeElement === note, win)
  await nextFrame(win)
  await nextFrame(win)
  assert.equal(calls, 1)
})

test('a cancelled re-focus does not run', async () => {
  const { win, doc, container, note } = page()
  const cancel = focusNowAndAfterEvent(() => note.focus(), () => doc.activeElement === note, win)
  container.focus()
  cancel()
  await nextFrame(win)
  await nextFrame(win)
  assert.equal(doc.activeElement, container, 'an editor torn down before the frame does not take focus')
})

test('a note refusing input while its editor loads keeps focus after the creating event', async () => {
  const { win, doc, container, note } = page()
  const release = refuseInputWhileLoading(note as unknown as HTMLElement)
  container.focus()
  await nextFrame(win)
  await nextFrame(win)
  assert.equal(doc.activeElement, note, 'keys typed during the load reach the refusing note, not the canvas')
  release()
})

test('focus the user moves to another field before the frame is not taken back', async () => {
  const { win, doc, container, note, field } = page()
  focusNowAndAfterEvent(() => note.focus(), () => doc.activeElement === note, win)
  container.focus() // the creating event's default action
  field.focus() // then the user clicks into another field
  await nextFrame(win)
  await nextFrame(win)
  assert.equal(doc.activeElement, field)
})

test('focus left on the page body is given back to the note', async () => {
  const { win, doc, note } = page()
  focusNowAndAfterEvent(() => note.focus(), () => doc.activeElement === note, win)
  note.blur()
  assert.equal(doc.activeElement, doc.body)
  await nextFrame(win)
  await nextFrame(win)
  assert.equal(doc.activeElement, note)
})
