import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { viewSelectionGuard, vimUndoRedoKeepingMode } from '../src/shapes/source-editor-history'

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
