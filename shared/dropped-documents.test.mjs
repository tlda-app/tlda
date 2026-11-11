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

test('only a dropped book-owned file is worth telling anyone; a file no root reaches is outside the project by design', async () => {
  const { reportableDropped } = await import('./dropped-documents.mjs')
  // 2026-11-11 07:53: after a deploy every project's startup settle sent "not
  // in the revision -- no document root reaches them" for scratch notes, an
  // AGENTS.md and other decks: about 20 notices, none of them a problem.
  assert.deepEqual(reportableDropped(['notes/scratch.md', 'AGENTS.md', 'decks/other.qmd']), [])
  assert.deepEqual(reportableDropped(['notes/scratch.md', 'shared/shared-code.qmd', '_quarto.yml']), ['shared/shared-code.qmd', '_quarto.yml'])
})
