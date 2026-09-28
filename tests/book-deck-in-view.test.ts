import assert from 'node:assert/strict'
import test from 'node:test'

import { deckFileInView } from '../src/loaders/bookDeckInView'

// A deck inside a book is a book page and behaves like one — including getting
// the navigator when it is the page in view. The whole-document format check
// (`format === 'slides'`) was a proxy for this that stopped being true when
// decks got embedded in books: a book deck loads the deck-mode iframe (whose
// bridge hides Reveal's native controls) inside an 'html' document that mounts
// no navigator, leaving a strip neither side can navigate.
//
// The gate is visibility, not the viewport center: in scroll view Reveal
// renders no native controls of its own, so the navigator is the only way to
// move and any visible part of the strip must mount it.

const box = (x: number, y: number, w: number, h: number) => ({ minX: x, minY: y, maxX: x + w, maxY: y + h })

const chapter = { bounds: box(0, 0, 800, 1200), meta: null }
const deck = {
  bounds: box(90800, 0, 1290, 1000),
  meta: { spatialWorldDocument: true, materializedFile: 'rv-slides.html' },
}
const slideInfo = [{ file: 'rv-slides.html', slides: [{ index: 0 }, { index: 1 }] }]

test('viewport centered on the deck resolves its file', () => {
  assert.equal(
    deckFileInView([chapter, deck], slideInfo, box(90800 - 5000, -2000, 12000, 5000)),
    'rv-slides.html',
  )
})

test('viewport deep in the strip still resolves: callers pass the live strip bounds, not the authored slide box', () => {
  // The loader sizes one slide; the shape resizes to the whole strip at
  // runtime. Testing the loader box would drop the navigator past slide one.
  const stripDeck = { ...deck, bounds: box(90800, 0, 69015, 1000) }
  assert.equal(deckFileInView([chapter, stripDeck], slideInfo, box(90800 + 35000, -2000, 10000, 5000)), 'rv-slides.html')
})

test('strip at the viewport edge resolves even with the center on empty canvas', () => {
  // His framing: the strip occupies the right quarter of the frame and the
  // viewport center sits on empty canvas left of it. The navigator is the
  // only control in scroll view, so this framing must mount it.
  const viewport = box(90800 - 3870, -2000, 5160, 5000)
  const cx = (viewport.minX + viewport.maxX) / 2
  assert.ok(cx < 90800, 'test setup: viewport center is off the strip')
  assert.equal(deckFileInView([chapter, deck], slideInfo, viewport), 'rv-slides.html')
})

test('viewport on the chapter alone resolves nothing', () => {
  assert.equal(deckFileInView([chapter, deck], slideInfo, box(-5000, -2000, 12000, 5000)), null)
})

test('viewport on empty canvas resolves nothing', () => {
  assert.equal(deckFileInView([chapter, deck], slideInfo, box(40000, -2000, 10000, 5000)), null)
})

test('viewport spanning chapter and deck resolves the deck', () => {
  // Zoomed out over both: the chapter is not a deck, so the visible deck wins.
  assert.equal(deckFileInView([chapter, deck], slideInfo, box(-1000, -2000, 95000, 5000)), 'rv-slides.html')
})

test('a deck entry with no slides in slideInfo resolves nothing', () => {
  assert.equal(deckFileInView([chapter, deck], [], box(90800 - 5000, -2000, 12000, 5000)), null)
})

test('a deck entry whose file has no slideInfo resolves nothing', () => {
  assert.equal(
    deckFileInView([chapter, deck], [{ file: 'other.html', slides: [{ index: 0 }] }], box(90800 - 5000, -2000, 12000, 5000)),
    null,
  )
})

test('a page without deck meta never resolves even with slides listed', () => {
  const plain = { bounds: box(90800, 0, 1290, 1000), meta: null }
  assert.equal(deckFileInView([chapter, plain], slideInfo, box(90800 - 5000, -2000, 12000, 5000)), null)
})
