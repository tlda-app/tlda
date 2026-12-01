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

// Skip, 2026-12-01: "it's supposed to be the current doc". A note opened on the
// canvas beside the deck is under the viewport: its outline is the TOC.
const box = (minX, minY, maxX, maxY) => ({ minX, minY, maxX, maxY })
const deckStrip = { id: 'shape:deck', type: 'html-page', url: '/docs/p/decks/d.html?_tldaDeck=1&view=scroll', bounds: box(0, 0, 10000, 1000) }
const deckWriting = { id: 'shape:deck-deck-writing', type: 'html-page', url: '/docs/p/decks/d.html', bounds: box(0, 2000, 3000, 6000), deckWriting: true }
const note = { id: 'shape:note', type: 'html-page', url: '/docs/p/notes/wireframe.html', bounds: box(20000, 0, 20800, 1200) }
const own = new Set(['shape:deck'])

test('the note under the centre is the document whose outline the TOC shows', async () => {
  const { foreignDocumentUnderCentre } = await import('../src/panels/tocDocumentInView.ts')
  assert.equal(foreignDocumentUnderCentre({ x: 20400, y: 600 }, [deckStrip, deckWriting, note], own), 'shape:note')
})

test('the deck, its strip or its Writing arrangement under the centre leaves the TOC to the deck', async () => {
  const { foreignDocumentUnderCentre } = await import('../src/panels/tocDocumentInView.ts')
  assert.equal(foreignDocumentUnderCentre({ x: 500, y: 500 }, [deckStrip, deckWriting, note], own), null)
  assert.equal(foreignDocumentUnderCentre({ x: 1000, y: 3000 }, [deckStrip, deckWriting, note], own), null)
  assert.equal(foreignDocumentUnderCentre({ x: 15000, y: 500 }, [deckStrip, deckWriting, note], own), null, 'a gap is nobody')
})
