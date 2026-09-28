import assert from 'node:assert/strict'
import test from 'node:test'

import { deckFileInView } from '../src/loaders/bookDeckInView'

// A deck inside a book is a book page and behaves like one — including getting
// the navigator when it is the page in view. The whole-document format check
// (`format === 'slides'`) was a proxy for this that stopped being true when
// decks got embedded in books: a book deck loads the deck-mode iframe (whose
// bridge hides Reveal's native controls) inside an 'html' document that mounts
// no navigator, leaving a strip neither side can navigate.

const box = (x: number, y: number, w: number, h: number) => ({ minX: x, minY: y, maxX: x + w, maxY: y + h })

const chapter = { bounds: box(0, 0, 800, 1200), meta: null }
const deck = {
  bounds: box(90800, 0, 1290, 1000),
  meta: { spatialWorldDocument: true, materializedFile: 'rv-slides.html' },
}
const slideInfo = [{ file: 'rv-slides.html', slides: [{ index: 0 }, { index: 1 }] }]

test('viewport center on the deck resolves its file', () => {
  assert.equal(
    deckFileInView([chapter, deck], slideInfo, { x: 90800 + 645, y: 500 }),
    'rv-slides.html',
  )
})

test('viewport center deep in the strip still resolves: callers pass the live strip bounds, not the authored slide box', () => {
  // The loader sizes one slide; the shape resizes to the whole strip at
  // runtime. Testing the loader box would drop the navigator past slide one.
  const stripDeck = { ...deck, bounds: box(90800, 0, 69015, 1000) }
  assert.equal(deckFileInView([chapter, stripDeck], slideInfo, { x: 90800 + 40000, y: 500 }), 'rv-slides.html')
})

test('viewport center on the chapter resolves nothing', () => {
  assert.equal(deckFileInView([chapter, deck], slideInfo, { x: 400, y: 600 }), null)
})

test('viewport center on empty canvas resolves nothing', () => {
  assert.equal(deckFileInView([chapter, deck], slideInfo, { x: 45000, y: 500 }), null)
})

test('a deck entry with no slides in slideInfo resolves nothing', () => {
  assert.equal(deckFileInView([chapter, deck], [], { x: 90800 + 645, y: 500 }), null)
})

test('a deck entry whose file has no slideInfo resolves nothing', () => {
  assert.equal(
    deckFileInView([chapter, deck], [{ file: 'other.html', slides: [{ index: 0 }] }], { x: 90800 + 645, y: 500 }),
    null,
  )
})

test('a page without deck meta never resolves even with slides listed', () => {
  const plain = { bounds: box(90800, 0, 1290, 1000), meta: null }
  assert.equal(deckFileInView([chapter, plain], slideInfo, { x: 90800 + 645, y: 500 }), null)
})
