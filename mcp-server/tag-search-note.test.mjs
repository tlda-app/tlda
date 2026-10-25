import test from 'node:test'
import assert from 'node:assert/strict'
import { tagSearchNote } from './tag-search-note.mjs'

test('a tag reply says when search will find it', () => {
  assert.match(tagSearchNote(true), /once the room snapshot saves, about 2 seconds/)
})

test('a note that is not a tag says nothing about search', () => {
  assert.equal(tagSearchNote(false), '')
  assert.equal(tagSearchNote(undefined), '')
})
