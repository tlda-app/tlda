import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { injectBridge } from '../server/lib/html-injector.mjs'
import {
  ANCHOR_RESOLVE_TIMEOUT_MS,
  bookMemberLinkPath,
  createLinkPeekTracker,
  createNavigateDedupe,
  docviewInLayoutExtent,
  findNavigateTargetShape,
  htmlPageUrlMatchesTargetFile,
  iframeServesShapeId,
  isFailedDocumentLoad,
  resolvePageLinkPreviewHref,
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

// Membership as the testing server reported it on 2026-11-06 (primary book
// qtm285-book), trimmed to the members these links reach, plus a non-primary
// collection that claims the same deck under another project name.
const HW6_PAGE = '/docs/homework-06/homework/homework-06.html?_tldaShape=shape:homework-06-page-0'
const HW7_PAGE = '/docs/homework-07/homework/homework-07.html?_tldaShape=shape:homework-07-page-0'
const BOOKS = [
  { owner: 'index', members: [
    { item: 'decks/georgia-oct29.qmd', name: 'georgia-oct29-stale', state: 'linked' },
  ] },
  { owner: 'qtm285-book', primary: true, members: [
    { item: 'homework/homework-random-variables-and-moments.qmd', name: 'homework-random-variables-and-moments', state: 'linked' },
    { item: 'homework/homework-06.qmd', name: 'homework-06', state: 'linked' },
    { item: 'homework/homework-07.qmd', name: 'homework-07', state: 'linked' },
    { item: 'decks/georgia-oct29.qmd', name: 'georgia-oct29', state: 'linked' },
    { item: 'decks/nsw-precision-nov05.qmd', name: 'nsw-precision-nov05', state: 'linked' },
    { item: 'chapters/chapter-unbound.qmd', name: 'chapter-unbound', state: 'unbound' },
  ] },
]

test('a sibling homework link opens in the member project that owns the file', () => {
  assert.equal(
    bookMemberLinkPath('homework-random-variables-and-moments.html', HW6_PAGE, BOOKS),
    '/docs/homework-random-variables-and-moments/homework/homework-random-variables-and-moments.html',
  )
})

test('a companion -solutions.html link resolves to the member project that owns the homework', () => {
  assert.equal(
    bookMemberLinkPath('homework-06-solutions.html', HW7_PAGE, BOOKS),
    '/docs/homework-06/homework/homework-06-solutions.html',
  )
})

test('a parent-relative deck link resolves through the primary book first', () => {
  assert.equal(
    bookMemberLinkPath('../decks/georgia-oct29.html', HW6_PAGE, BOOKS),
    '/docs/georgia-oct29/decks/georgia-oct29.html',
  )
})

test('no book member owns the file: the link is left to its own failure report', () => {
  assert.equal(bookMemberLinkPath('homework-not-in-the-book.html', HW6_PAGE, BOOKS), null)
  assert.equal(bookMemberLinkPath('homework-not-in-the-book-solutions.html', HW6_PAGE, BOOKS), null)
  assert.equal(bookMemberLinkPath('../chapters/chapter-unbound.html', HW6_PAGE, BOOKS), null)
  assert.equal(bookMemberLinkPath('homework-random-variables-and-moments.html', HW6_PAGE, []), null)
})

test('paths the existing handler already understands are not rewritten', () => {
  assert.equal(bookMemberLinkPath('/docs/other/x.html', HW6_PAGE, BOOKS), null)
  assert.equal(bookMemberLinkPath('https://example.org/a.html', HW6_PAGE, BOOKS), null)
  assert.equal(bookMemberLinkPath('', HW6_PAGE, BOOKS), null)
  assert.equal(bookMemberLinkPath('a.html', null, BOOKS), null)
})

test('resolvePageLinkPreviewHref resolves cross-project deck, homework, and solutions links to /docs/<member>/<file>.html#<anchor>', () => {
  assert.equal(
    resolvePageLinkPreviewHref('../decks/nsw-precision-nov05.html', 'their-peers', HW7_PAGE, BOOKS),
    '/docs/nsw-precision-nov05/decks/nsw-precision-nov05.html#their-peers',
  )
  assert.equal(
    resolvePageLinkPreviewHref('../decks/nsw-precision-nov05.html', '/what-do-we-do-about-it', HW7_PAGE, BOOKS),
    '/docs/nsw-precision-nov05/decks/nsw-precision-nov05.html#what-do-we-do-about-it',
  )
  assert.equal(
    resolvePageLinkPreviewHref('homework-06.html', 'review-power-for-the-turnout-gap', HW7_PAGE, BOOKS),
    '/docs/homework-06/homework/homework-06.html#review-power-for-the-turnout-gap',
  )
  assert.equal(
    resolvePageLinkPreviewHref('../decks/georgia-oct29.html', 'allocation-optimum', HW7_PAGE, BOOKS),
    '/docs/georgia-oct29/decks/georgia-oct29.html#allocation-optimum',
  )
  assert.equal(
    resolvePageLinkPreviewHref('homework-06-solutions.html', 'exr-vote-share-allocation', HW7_PAGE, BOOKS),
    '/docs/homework-06/homework/homework-06-solutions.html#exr-vote-share-allocation',
  )
})

test('resolvePageLinkPreviewHref handles same-document anchors, direct /docs/ paths, and rejects anchorless or external links', () => {
  assert.equal(
    resolvePageLinkPreviewHref(null, 'sec-intro', HW7_PAGE, BOOKS),
    '/docs/homework-07/homework/homework-07.html#sec-intro',
  )
  assert.equal(
    resolvePageLinkPreviewHref('/docs/georgia-oct29/decks/georgia-oct29.html', '#/allocation-optimum', HW7_PAGE, []),
    '/docs/georgia-oct29/decks/georgia-oct29.html#allocation-optimum',
  )
  assert.equal(resolvePageLinkPreviewHref('../decks/georgia-oct29.html', '', HW7_PAGE, BOOKS), null)
  assert.equal(resolvePageLinkPreviewHref('../decks/georgia-oct29.html', '#/', HW7_PAGE, BOOKS), null)
  assert.equal(resolvePageLinkPreviewHref('https://example.org/deck.html', 'slide-1', HW7_PAGE, BOOKS), null)
})

const bridgeWindows = []
test.after(() => {
  for (const w of bridgeWindows) {
    try { w.close() } catch { /* already closed */ }
  }
})

async function loadInjectedPage(bodyHtml, url = 'https://app.test/docs/homework-07/homework/homework-07.html?_tldaShape=shape:homework-07-page-0') {
  const html = injectBridge(`<html><head></head><body>${bodyHtml}</body></html>`, '')
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1])
  const dom = new JSDOM(`<!doctype html><html><body>${bodyHtml}</body></html>`, {
    url,
    runScripts: 'outside-only',
  })
  bridgeWindows.push(dom.window)
  const posted = []
  Object.defineProperty(dom.window, 'parent', {
    value: { postMessage: (data, target) => posted.push({ data, target }) },
  })
  for (const script of scripts) {
    try { dom.window.eval(script) } catch { /* browser-only APIs not under test */ }
  }
  if (dom.window.document.readyState !== 'complete') {
    await new Promise(resolve => dom.window.addEventListener('load', resolve))
  }
  await new Promise(resolve => setTimeout(resolve, 20))
  return { dom, posted }
}

test('chapter bridge: the eye before anchored deck, homework, and cross-file quarto-xref links posts tlda-page-link-hover and tlda-page-link-out; the words post nothing', async () => {
  const { dom, posted } = await loadInjectedPage([
    '<a id="deck-link" href="../decks/nsw-precision-nov05.html#their-peers"><span>their peers</span></a>',
    '<a id="sol-xref" class="quarto-xref" href="homework-06-solutions.html#exr-vote-share-allocation">Exercise 6.2</a>',
    '<a id="local-xref" class="quarto-xref" href="#exr-local">Exercise 7.1</a>',
    '<a id="bare-link" href="../decks/nsw-precision-nov05.html">bare deck</a>',
  ].join(''))
  posted.length = 0

  const deckLink = dom.window.document.getElementById('deck-link')
  const deckSpan = deckLink.querySelector('span')
  // Previews open from the eye before a link (src/previewEye.ts); its words post nothing.
  const eyeOf = link => {
    const eye = link.previousElementSibling
    assert.ok(eye?.classList.contains('tlda-preview-eye'), `an eye stands before #${link.id}`)
    return eye
  }
  deckSpan.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
  deckLink.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true, clientX: 40, clientY: 55 }))
  assert.deepEqual(posted.map(p => p.data?.type).filter(type => /^tlda-page-link-/.test(type)), [])
  const deckEye = eyeOf(deckLink)
  deckEye.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
  const hoverMsgs = posted.filter(p => p.data?.type === 'tlda-page-link-hover')
  assert.equal(hoverMsgs.length, 1)
  assert.equal(hoverMsgs[0].data.shapeId, 'shape:homework-07-page-0')
  assert.equal(hoverMsgs[0].data.targetFile, 'nsw-precision-nov05.html')
  assert.equal(hoverMsgs[0].data.targetPath, '../decks/nsw-precision-nov05.html')
  assert.equal(hoverMsgs[0].data.anchor, 'their-peers')
  assert.equal(hoverMsgs[0].data.text, 'their peers')
  assert.equal(hoverMsgs[0].data.eyeTrigger, 'hover')

  deckEye.dispatchEvent(new dom.window.MouseEvent('mouseout', { bubbles: true, clientX: 40, clientY: 55 }))
  const outMsgs = posted.filter(p => p.data?.type === 'tlda-page-link-out')
  assert.equal(outMsgs.length, 1)
  assert.equal(outMsgs[0].data.clientX, 40)
  assert.equal(outMsgs[0].data.clientY, 55)

  // Cross-file quarto-xref has an eye that posts tlda-page-link-hover, while same-document quarto-xref and anchorless links get none.
  posted.length = 0
  eyeOf(dom.window.document.getElementById('sol-xref')).dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
  assert.equal(posted.filter(p => p.data?.type === 'tlda-page-link-hover').length, 1)
  assert.equal(posted[0].data.targetPath, 'homework-06-solutions.html')
  assert.equal(posted[0].data.anchor, 'exr-vote-share-allocation')

  posted.length = 0
  for (const id of ['local-xref', 'bare-link']) {
    const link = dom.window.document.getElementById(id)
    assert.equal(link.previousElementSibling?.classList.contains('tlda-preview-eye') ?? false, false, `#${id} gets no eye`)
    link.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
  }
  assert.equal(posted.filter(p => p.data?.type === 'tlda-page-link-hover').length, 0)
})
