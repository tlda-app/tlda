import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState, type Extension } from '@codemirror/state'
import { history, redo, undo } from '@codemirror/commands'
import { remoteEditsStayOutOfHistory } from '../src/shapes/source-editor-history'

function editor(extensions: Extension[]) {
  let state = EditorState.create({ doc: 'one\ntwo\nthree\n', extensions: [history(), ...extensions] })
  const target = { get state() { return state }, dispatch: (tr: any) => { state = tr.state } }
  return {
    text: () => state.doc.toString(),
    cursor: () => state.selection.main.head,
    select: (anchor: number) => target.dispatch(state.update({ selection: { anchor } })),
    local: (from: number, insert: string) => target.dispatch(state.update({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent: 'input.type' })),
    remote: (from: number, insert: string) => target.dispatch(state.update({ changes: { from, insert } })),
    undo: () => undo(target),
    redo: () => redo(target),
  }
}

test('undo removes the local edit and leaves a collaborator edit made after it', () => {
  let applyingRemote = false
  const e = editor([remoteEditsStayOutOfHistory(() => applyingRemote)])
  e.local(0, 'LOCAL ')
  applyingRemote = true
  e.remote(e.text().length, 'REMOTE\n')
  applyingRemote = false

  assert.equal(e.text(), 'LOCAL one\ntwo\nthree\nREMOTE\n')
  e.undo()
  assert.equal(e.text(), 'one\ntwo\nthree\nREMOTE\n')
  e.redo()
  assert.equal(e.text(), 'LOCAL one\ntwo\nthree\nREMOTE\n')
})

test('control: without the extension undo removes the collaborator edit first', () => {
  const e = editor([])
  e.local(0, 'LOCAL ')
  e.remote(e.text().length, 'REMOTE\n')

  e.undo()
  assert.equal(e.text(), 'LOCAL one\ntwo\nthree\n')
})

test('remote insertion maps the caret and local undo/redo around the new location', () => {
  let applyingRemote = false
  const e = editor([remoteEditsStayOutOfHistory(() => applyingRemote)])
  e.select(4)
  e.local(4, 'LOCAL ')
  applyingRemote = true
  e.remote(0, 'REMOTE\n')
  applyingRemote = false
  assert.equal(e.cursor(), 17)
  e.undo()
  assert.equal(e.text(), 'REMOTE\none\ntwo\nthree\n')
  assert.equal(e.cursor(), 11)
  e.redo()
  assert.equal(e.text(), 'REMOTE\none\nLOCAL two\nthree\n')
  assert.equal(e.cursor(), 17)
})
