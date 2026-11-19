import test from 'node:test'
import assert from 'node:assert/strict'
import { describeDropped, partitionDropped } from './dropped-documents.mjs'

test('book-owned files are split from unreached ones', () => {
  const { bookOwned, unreached } = partitionDropped(['decks/other.qmd', 'shared/new.qmd', 'bin/x.mjs', '_quarto.yml', '_extensions/a/b.qmd'])
  assert.deepEqual(unreached, ['decks/other.qmd'])
  assert.deepEqual(bookOwned, ['shared/new.qmd', 'bin/x.mjs', '_quarto.yml', '_extensions/a/b.qmd'])
})

test('a book-owned drop does not claim that no root reaches it', () => {
  const message = describeDropped(['shared/new.qmd'])
  assert.doesNotMatch(message, /no document root reaches/)
  assert.match(message, /book-owned path .* absent from, or differing from, the item's base commit: shared\/new\.qmd\. Land it in the book base, then relink\./)
})

test('an unreached drop keeps its message', () => {
  assert.match(describeDropped(['outline.md']), /no document root reaches it: outline\.md\./)
})

test('an excluded guidance file does not require becoming a document root', () => {
  const message = describeDropped(['AGENTS.md'])
  assert.match(message, /no document root reaches it: AGENTS\.md\./)
  assert.match(message, /If intended as document content, reference it/)
  assert.match(message, /Local guidance need not be included\./)
})

test('a course checkout reports counts and a short sample instead of every dropped path', () => {
  const unreached = Array.from({ length: 1000 }, (_, i) => `decks/lesson-${i}.qmd`)
  const bookOwned = Array.from({ length: 100 }, (_, i) => `shared/chapter-${i}.qmd`)
  const message = describeDropped([...unreached, ...bookOwned])
  assert.match(message, /1000 tracked files/)
  assert.match(message, /100 files.*book-owned/)
  for (const file of [unreached[0], unreached[4], bookOwned[0], bookOwned[4]]) assert.ok(message.includes(file))
  for (const file of [unreached[5], unreached[999], bookOwned[5], bookOwned[99]]) assert.ok(!message.includes(file))
  assert.match(message, /995 more/)
  assert.match(message, /95 more/)
  assert.ok(message.length < 1200, `bounded chat message: ${message.length} characters`)
})
