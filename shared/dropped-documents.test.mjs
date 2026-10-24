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
