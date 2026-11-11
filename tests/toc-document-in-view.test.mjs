import assert from 'node:assert/strict'
import test from 'node:test'
import { documentInView } from '../src/panels/tocDocumentInView.ts'

const DECK = 'decks/deck.html'
const HW = 'homework/hw.html'
const READER = 'readers/reader.html'

test('the document under the centre is in view, and becomes the held one', () => {
  assert.deepEqual(documentInView([DECK, HW], 2, null), { page: 2, held: HW })
  assert.deepEqual(documentInView([DECK, HW], 1, HW), { page: 1, held: DECK })
})

test('over a gap the held document stays in view', () => {
  assert.deepEqual(documentInView([DECK, HW], 0, HW), { page: 2, held: HW })
})

test('nothing held yet over a gap: the first document', () => {
  assert.deepEqual(documentInView([DECK, HW], 0, null), { page: 1, held: DECK })
})

test('reordered over a gap: the held document is found where it now is', () => {
  // Held as page 2 before the reorder; a remembered index would now name DECK.
  const before = documentInView([DECK, HW], 2, null)
  const after = documentInView([HW, DECK], 0, before.held)
  assert.deepEqual(after, { page: 1, held: HW })
  assert.notEqual(after.page, before.page)
})

test('removed over a gap: the first document', () => {
  const before = documentInView([DECK, HW, READER], 3, null)
  assert.deepEqual(documentInView([DECK, HW], 0, before.held), { page: 1, held: DECK })
})

test('replaced over a gap: the first document, not the newcomer in its place', () => {
  const before = documentInView([DECK, HW], 2, null)
  assert.deepEqual(documentInView([DECK, READER], 0, before.held), { page: 1, held: DECK })
})

test('a centre page past the end of the set is a gap, not a document', () => {
  assert.deepEqual(documentInView([DECK, HW], 3, HW), { page: 2, held: HW })
})
