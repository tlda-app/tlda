import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ANCHOR_RESOLVE_TIMEOUT_MS,
  createLinkPeekTracker,
  createNavigateDedupe,
  docviewInLayoutExtent,
  findNavigateTargetShape,
  htmlPageUrlMatchesTargetFile,
  iframeServesShapeId,
  isFailedDocumentLoad,
} from '../src/html-page-navigation-helpers.ts'

// A navigation that resolves to nothing is silent: no error, no motion, and a
// click that simply does nothing. These are the encodings the book has to
// answer to, measured on the served book rather than reasoned about.

const CHAPTER_URL =
  'https://tlda-fly.cormorant-matrix.ts.net/docs/qtm285-book/app/book/chapters/chapter-sampling.html'

test('a .qmd link resolves to the chapter .html the shape serves', () => {
  // The served course index links `chapter-bootstrap-slides.qmd`; the shape
  // serves the rendered `.html`. Authors write `.qmd`, Quarto keeps some of
  // those hrefs, and the click used to match nothing.
  assert.equal(
    htmlPageUrlMatchesTargetFile(
      'https://tlda-fly.cormorant-matrix.ts.net/docs/qtm285-book/app/book/decks/chapter-bootstrap-slides.html',
      'chapter-bootstrap-slides.qmd',
    ),
    true,
  )
})

test('a .qmd link keeps working with a path prefix', () => {
  assert.equal(htmlPageUrlMatchesTargetFile(CHAPTER_URL, 'chapters/chapter-sampling.qmd'), true)
})

test('an unrelated file still matches nothing', () => {
  assert.equal(htmlPageUrlMatchesTargetFile(CHAPTER_URL, 'chapter-models.html'), false)
  assert.equal(htmlPageUrlMatchesTargetFile(CHAPTER_URL, 'chapter-models.qmd'), false)
  assert.equal(htmlPageUrlMatchesTargetFile(CHAPTER_URL, ''), false)
})

const shapes = [
  { id: 'shape:book-page-1', props: { url: `${CHAPTER_URL}` } },
  {
    id: 'shape:book-page-2',
    props: {
      url: 'https://tlda-fly.cormorant-matrix.ts.net/docs/qtm285-book/app/book/chapters/chapter-models.html',
    },
  },
]

test('resolution by file finds the shape serving it', () => {
  assert.equal(
    findNavigateTargetShape(shapes, 'chapter-models.html', 'shape:book-page-1')?.id,
    'shape:book-page-2',
  )
})

test('resolution by file never falls back to the clicking shape', () => {
  // An unknown file with a valid clicking-shape id resolves to nothing — the
  // caller reports it loudly — rather than quietly landing somewhere unasked.
  assert.equal(
    findNavigateTargetShape(shapes, 'missing-chapter.html', 'shape:book-page-1'),
    null,
  )
})

test('a same-page anchor resolves to the clicking shape', () => {
  assert.equal(
    findNavigateTargetShape(shapes, null, 'shape:book-page-1')?.id,
    'shape:book-page-1',
  )
})

test('an anchor with no shape and no file resolves to nothing', () => {
  assert.equal(findNavigateTargetShape(shapes, null, null), null)
  assert.equal(findNavigateTargetShape(shapes, '', ''), null)
})

test('a margin docview is in the visible layout', () => {
  // Measured on the index canvas: the slot docview sits 440 units left of the
  // index. Membership is document-relative, so the camera plays no part.
  const doc = { x: 0, y: 0, w: 800, h: 10876 }
  assert.equal(docviewInLayoutExtent(doc, { x: -440, y: 0, w: 400, h: 300 }), true)
})

test('a docview 24,000 units out is not in the visible layout', () => {
  // Measured on the chapter canvas: clicks wrote here and returned without
  // moving the camera, so nothing visible happened.
  const doc = { x: 0, y: 0, w: 800, h: 7771 }
  assert.equal(docviewInLayoutExtent(doc, { x: -24533, y: -584, w: 504, h: 147 }), false)
})

test('a docview a deck above the document is in the visible layout', () => {
  const doc = { x: 0, y: 2000, w: 1600, h: 900 }
  assert.equal(docviewInLayoutExtent(doc, { x: 100, y: 1500, w: 400, h: 300 }), true)
})

test('a docview pages below the document is not in the visible layout', () => {
  const doc = { x: 0, y: 0, w: 800, h: 7771 }
  assert.equal(docviewInLayoutExtent(doc, { x: 0, y: 30000, w: 400, h: 300 }), false)
})

test('a repeated untouched peek commits', () => {
  const tracker = createLinkPeekTracker()
  tracker.recordPeek('page:one', 'shape:book-page-1::fig-a')
  assert.equal(tracker.shouldCommit('page:one', 'shape:book-page-1::fig-a'), true)
})

test('touching the docview between clicks keeps peeking', () => {
  const tracker = createLinkPeekTracker()
  tracker.recordPeek('page:one', 'shape:book-page-1::fig-a')
  tracker.noteTouch()
  assert.equal(tracker.shouldCommit('page:one', 'shape:book-page-1::fig-a'), false)
})

test('a different link, anchor, or page does not commit', () => {
  const tracker = createLinkPeekTracker()
  tracker.recordPeek('page:one', 'shape:book-page-1::fig-a')
  assert.equal(tracker.shouldCommit('page:one', 'shape:book-page-1::fig-b'), false)
  assert.equal(tracker.shouldCommit('page:one', 'shape:book-page-2::fig-a'), false)
  assert.equal(tracker.shouldCommit('page:two', 'shape:book-page-1::fig-a'), false)
})

test('the anchor wait covers a slow cold chapter load', () => {
  // Measured on testing: chapter-comparing-two-groups took 27.8s from click
  // to first positions. Anything under that strands a cold cross-chapter
  // click at the top of the chapter.
  assert.ok(ANCHOR_RESOLVE_TIMEOUT_MS >= 60000)
})

test('committing clears the peek, so the next click peeks again', () => {
  const tracker = createLinkPeekTracker()
  tracker.recordPeek('page:one', 'shape:book-page-1::fig-a')
  assert.equal(tracker.shouldCommit('page:one', 'shape:book-page-1::fig-a'), true)
  tracker.clear()
  assert.equal(tracker.shouldCommit('page:one', 'shape:book-page-1::fig-a'), false)
})

test('an iframe serves a shape when its src carries the shape param', () => {
  const src = `${CHAPTER_URL}?_tldaShape=shape:book-page-1&_tldaDoc=book`
  assert.equal(iframeServesShapeId(src, 'shape:book-page-1'), true)
  assert.equal(iframeServesShapeId(src, 'shape:book-page-2'), false)
})

test('an iframe without a src serves no shape', () => {
  assert.equal(iframeServesShapeId(null, 'shape:book-page-1'), false)
  assert.equal(iframeServesShapeId(undefined, 'shape:book-page-1'), false)
  assert.equal(iframeServesShapeId(CHAPTER_URL, ''), false)
})

test('a sibling mount re-dispatching the same post does not handle it', () => {
  const dedupe = createNavigateDedupe()
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-a::0'), true)
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-a::0'), false)
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-a::0'), false)
})

test('a different post still handles while one is claimed', () => {
  const dedupe = createNavigateDedupe()
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-a::0'), true)
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-b::0'), true)
})

test('a real second click after the clear timer fires handles again', async () => {
  const dedupe = createNavigateDedupe()
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-a::0'), true)
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-a::0'), false)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-a::0'), true)
})

test('the guard survives a microtask checkpoint between siblings', async () => {
  // Measured in Chromium: for one post the order is listener, microtask,
  // listener — so a microtask-cleared guard releases before the sibling runs.
  const dedupe = createNavigateDedupe()
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-a::0'), true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(dedupe.shouldHandle('navigate::shape:1::::fig-a::0'), false)
})

// A missing file loads "successfully" as far as the frame is concerned: the
// /docs 404 JSON body becomes the frame's whole document. The detector is what
// converts that into a named placeholder instead of the raw body painting.

test('a JSON error document reads as a failed load', () => {
  assert.equal(
    isFailedDocumentLoad({
      contentDocument: {
        contentType: 'application/json',
        body: { innerText: '{"error":"Not found"}' },
      },
    }),
    true,
  )
})

test('an error body with a lost content type still reads as failed', () => {
  assert.equal(
    isFailedDocumentLoad({
      contentDocument: {
        contentType: 'text/html',
        body: { innerText: '  {"error":"Not found"}\n' },
      },
    }),
    true,
  )
})

test('a real document never reads as failed', () => {
  assert.equal(
    isFailedDocumentLoad({
      contentDocument: {
        contentType: 'text/html',
        body: { innerText: 'Homework — Random Variables' },
      },
    }),
    false,
  )
})

test('an unreadable frame reads as nothing declared, not failed', () => {
  assert.equal(isFailedDocumentLoad(null), false)
  assert.equal(isFailedDocumentLoad(undefined), false)
  assert.equal(isFailedDocumentLoad({ contentDocument: null }), false)
  assert.equal(
    isFailedDocumentLoad({
      get contentDocument() { throw new Error('cross-origin') },
    }),
    false,
  )
})
