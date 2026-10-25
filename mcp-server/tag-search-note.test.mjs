import test from 'node:test'
import assert from 'node:assert/strict'
import { tagSearchNote } from './tag-search-note.mjs'

test('a tag on a source line says search finds it once the snapshot saves, if it has a source file and line on a linked project', () => {
  const note = tagSearchNote(true, 20)
  assert.match(note, /search finds this tag once the room snapshot saves \(usually seconds/)
  assert.match(note, /up to about a minute for a newly linked project/)
  assert.match(note, /, if it was saved with a source file and line on a linked project;/)
  assert.match(note, /without a source file, or on unlinked projects, are not indexed/)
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
