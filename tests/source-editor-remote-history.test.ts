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
    local: (from: number, insert: string) => target.dispatch(state.update({ changes: { from, insert }, userEvent: 'input.type' })),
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
