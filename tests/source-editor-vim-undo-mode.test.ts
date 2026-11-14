import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { handleEscapeForVim, viewSelectionGuard, vimUndoRedoKeepingMode } from '../src/shapes/source-editor-history'

function keysFor(wasInsertMode: boolean, redoRequested: boolean) {
  const keys: string[] = []
  vimUndoRedoKeepingMode((key) => keys.push(key), wasInsertMode, redoRequested)
  return keys
}

test('undo while typing leaves insert mode, undoes, and re-enters insert mode', () => {
  assert.deepEqual(keysFor(true, false), ['<Esc>', 'u', 'i'])
})

test('redo while typing re-enters insert mode too', () => {
  assert.deepEqual(keysFor(true, true), ['<Esc>', '<C-r>', 'i'])
})

test('undo and redo from normal mode stay in normal mode', () => {
  assert.deepEqual(keysFor(false, false), ['<Esc>', 'u'])
  assert.deepEqual(keysFor(false, true), ['<Esc>', '<C-r>'])
})

// A stand-in for a Vim editor with an empty undo history: <Esc> from insert mode
// moves the cursor one character left, and `u` / <C-r> change nothing.
function fakeVimView(doc: string, cursor: number) {
  const view = {
    state: EditorState.create({ doc, selection: { anchor: cursor } }),
    dispatch(spec: any) { view.state = view.state.update(spec).state },
  }
  const handleKey = (key: string) => {
    if (key === '<Esc>') view.dispatch({ selection: { anchor: Math.max(0, view.state.selection.main.head - 1) } })
  }
  return { view, handleKey }
}

test('undo or redo with nothing to undo leaves the cursor where it was in insert mode', () => {
  for (const redoRequested of [false, true]) {
    const { view, handleKey } = fakeVimView('one two three', 8)
    vimUndoRedoKeepingMode(handleKey, true, redoRequested, viewSelectionGuard(view))
    assert.equal(view.state.selection.main.head, 8)
  }
})

test('repeating it does not walk the cursor left', () => {
  const { view, handleKey } = fakeVimView('one two three', 8)
  for (let i = 0; i < 5; i += 1) vimUndoRedoKeepingMode(handleKey, true, false, viewSelectionGuard(view))
  assert.equal(view.state.selection.main.head, 8)
})

test('without the guard the cursor walks left (control)', () => {
  const { view, handleKey } = fakeVimView('one two three', 8)
  for (let i = 0; i < 3; i += 1) vimUndoRedoKeepingMode(handleKey, true, false)
  assert.equal(view.state.selection.main.head, 5)
})

test('when the document changed, the selection Vim chose is kept', () => {
  const { view, handleKey } = fakeVimView('one two three', 8)
  const undoing = (key: string) => {
    handleKey(key)
    if (key === 'u') view.dispatch({ changes: { from: 0, to: 4 }, selection: { anchor: 0 } })
  }
  vimUndoRedoKeepingMode(undoing, true, false, viewSelectionGuard(view))
  assert.equal(view.state.doc.toString(), 'two three')
  assert.equal(view.state.selection.main.head, 0)
})

test('Escape in Vim insert or visual mode is run through Vim first and does not bubble to the canvas', () => {
  const view = {} as unknown as EditorView
  let stopped = 0
  const event = { key: 'Escape', stopPropagation: () => { stopped += 1 } }
  const left: string[] = []
  assert.equal(handleEscapeForVim(event, view, () => { left.push('vim'); return true }), false)
  assert.deepEqual(left, ['vim'])
  assert.equal(stopped, 1)
})

test('Escape in Vim normal mode stays in the editor too', () => {
  // tldraw's container keydown focuses the canvas on any Escape that reaches it,
  // so a normal-mode Escape that bubbled took the editor's focus away.
  const view = {} as unknown as EditorView
  let stopped = 0
  assert.equal(handleEscapeForVim({ key: 'Escape', stopPropagation: () => { stopped += 1 } }, view, () => false), false)
  assert.equal(stopped, 1)
})

test('keys other than Escape are left alone', () => {
  const view = {} as unknown as EditorView
  let stopped = 0
  let asked = 0
  assert.equal(handleEscapeForVim({ key: 'a', stopPropagation: () => { stopped += 1 } }, view, () => { asked += 1; return true }), false)
  assert.equal(stopped, 0)
  assert.equal(asked, 0)
})

test('in the fleet HUD, a click on the source editor cursor reaches the text', async () => {
  // The HUD gives every element in the source editor pointer-events: auto, which
  // made Vim's block cursor take the click and left focus off the text.
  const { readFileSync } = await import('node:fs')
  const css = readFileSync(new URL('../src/overlays/FleetHUD.css', import.meta.url), 'utf8')
  const blanket = css.indexOf('.tl-shape[data-shape-type="fleet-source-editor"] *,')
  const cursor = css.search(/\.tl-shape\[data-shape-type="fleet-source-editor"\] \.cm-cursorLayer \*\s*\{\s*pointer-events: none !important;/)
  assert.ok(blanket >= 0 && cursor > blanket)
})
