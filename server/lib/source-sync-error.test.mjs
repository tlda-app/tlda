import assert from 'node:assert/strict'
import test from 'node:test'
import { sourceSyncError } from './source-sync-error.mjs'

const sentinel = syncErrorJson => ({ documents: [
  { state: { id: 'shape:doc-version--sentinel', typeName: 'shape', props: { syncErrorJson } } },
  { state: { id: 'shape:note-1', typeName: 'shape', props: {} } },
] })

test('a refused save on the sentinel makes sync health name it; a clear sentinel does not', () => {
  assert.equal(sourceSyncError(sentinel(JSON.stringify([{ message: 'deck: your save was not published: none of its documents is on the branch' }]))),
    'deck: your save was not published: none of its documents is on the branch')
  assert.equal(sourceSyncError(sentinel('')), null)
  assert.equal(sourceSyncError({ documents: [] }), null)
})
