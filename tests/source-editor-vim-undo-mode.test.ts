import assert from 'node:assert/strict'
import test from 'node:test'
import { vimUndoRedoKeepingMode } from '../src/shapes/source-editor-history'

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
