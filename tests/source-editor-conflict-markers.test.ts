import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { hasConflictMarkers, conflictMarkersAfterChanges } from '../src/shapes/source-editor-conflict-markers'

test('incremental marker detection agrees through split typing, deletion joins and resolution', () => {
  for (const char of ['<', '=', '>']) {
    let state = EditorState.create({ doc: 'start\nend' }), found = false
    for (let n = 0; n < 7; n++) {
      const tr = state.update({ changes: { from: 6, insert: char } })
      found = conflictMarkersAfterChanges(found, tr.changes, tr.newDoc)
      assert.equal(found, hasConflictMarkers(tr.newDoc.toString()))
      state = tr.state
    }
    const resolve = state.update({ changes: { from: 6, to: 13, insert: 'resolved' } })
    assert.equal(conflictMarkersAfterChanges(found, resolve.changes, resolve.newDoc), false)
    state = EditorState.create({ doc: char.repeat(3) + 'x' + char.repeat(4) })
    const join = state.update({ changes: { from: 3, to: 4 } })
    assert.equal(conflictMarkersAfterChanges(false, join.changes, join.newDoc), true)
  }
})

test('multiple remote changes and a retained marker use the same substring semantics', () => {
  let state = EditorState.create({ doc: 'alpha\nbeta\ngamma' })
  let tr = state.update({ changes: [{ from: 0, insert: 'ordinary' }, { from: 11, insert: '=======' }] })
  assert.equal(conflictMarkersAfterChanges(false, tr.changes, tr.newDoc), true)
  state = tr.state
  tr = state.update({ changes: { from: 1, insert: 'word' } })
  assert.equal(conflictMarkersAfterChanges(true, tr.changes, tr.newDoc), true)
  assert.equal(conflictMarkersAfterChanges(true, state.changes(), state.doc), true)
})
