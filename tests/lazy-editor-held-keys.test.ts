import assert from 'node:assert/strict'
import test from 'node:test'

// A math note loads CodeMirror when it starts editing. Keys typed before the
// module arrives are held and replayed into the editor, so none are lost and
// none reach the canvas as shortcuts.

async function editorWith(doc: string, useVim: boolean) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="host"></div>', { url: 'https://tlda.test/', pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver, Window: dom.window.Window, HTMLElement: dom.window.HTMLElement, requestAnimationFrame: (f: FrameRequestCallback) => setTimeout(() => f(0), 0), cancelAnimationFrame: clearTimeout })
  const cm6 = await import('../src/shapes/mathNoteCodeMirror')
  const view = new cm6.EditorView({
    state: cm6.EditorState.create({ doc, extensions: useVim ? [cm6.vim()] : [] }),
    parent: dom.window.document.getElementById('host')!,
  })
  view.dispatch({ selection: { anchor: doc.length } })
  const keys = (...names: string[]) => names.map(key => new dom.window.KeyboardEvent('keydown', { key }) as unknown as KeyboardEvent)
  return { cm6, view, keys }
}

test('without vim, held keys are typed at the cursor in order', async () => {
  const { cm6, view, keys } = await editorWith('x = ', false)
  assert.equal(cm6.replayHeldKeys(view, keys('a', 'b', 'Enter', 'c', 'd', 'Backspace'), false), true)
  assert.equal(view.state.doc.toString(), 'x = ab\nc')
  view.destroy()
})

test('without vim, a held Escape leaves the editor after the keys before it', async () => {
  const { cm6, view, keys } = await editorWith('', false)
  assert.equal(cm6.replayHeldKeys(view, keys('q', 'Escape', 'z'), false), false)
  assert.equal(view.state.doc.toString(), 'q', 'keys after the Escape are not typed')
  view.destroy()
})

test('with vim, held keys go through vim: insert, type, then leave', async () => {
  const { cm6, view, keys } = await editorWith('$x$', true)
  assert.equal(cm6.replayHeldKeys(view, keys('A', ' ', 'y'), true), true)
  assert.equal(view.state.doc.toString(), '$x$ y', 'A appends in insert mode')
  assert.equal(cm6.replayHeldKeys(view, keys('Escape'), true), true, 'Escape in insert returns to normal mode')
  assert.equal(cm6.replayHeldKeys(view, keys('Escape'), true), false, 'Escape in normal mode leaves the editor')
  view.destroy()
})
