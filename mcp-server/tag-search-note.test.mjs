import test from 'node:test'
import assert from 'node:assert/strict'
import { tagSearchNote } from './tag-search-note.mjs'

test('a tag on a source line says search should find it once the snapshot saves', () => {
  const note = tagSearchNote(true, 20)
  assert.match(note, /should find this tag shortly, once the room snapshot saves/)
  assert.match(note, /up to about a minute for a newly linked project/)
  assert.match(note, /linked source/)
})

test('a tag placed by page, with no source line, says search will not find it', () => {
  for (const line of [undefined, null, 0, '']) {
    assert.match(tagSearchNote(true, line), /search will not find this tag/)
  }
})

test('a note that is not a tag says nothing about search', () => {
  assert.equal(tagSearchNote(false, 20), '')
  assert.equal(tagSearchNote(undefined, 20), '')
})
