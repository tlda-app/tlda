import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import type { HtmlPageEntry } from '../src/loaders/htmlLoader'
import { pagesForView } from '../src/loaders/documentFormatRouting'
import { orphanedDocumentPageIds } from '../src/loaders/createShapes'

// tldraw opens an internal MessagePort when its runtime is imported. Capture
// only the handles introduced by this test's dynamic import, then close them so
// the Node test worker can finish naturally instead of timing out.
const handlesBeforeTldraw = new Set(process._getActiveHandles())
const { createHtmlDocumentFromPageInfo } = await import('../src/loaders/htmlLoader')
const tldrawHandles = process._getActiveHandles().filter(handle => !handlesBeforeTldraw.has(handle))
after(() => {
  for (const handle of tldrawHandles) {
    if (handle.constructor?.name === 'MessagePort' && 'close' in handle) {
      ;(handle as { close: () => void }).close()
    }
  }
})

/**
 * project > map > doc. A map is one TLDraw page; a doc is a place on it. The
 * builder says which chapter a doc belongs to via `map`; `group` remains the
 * separate side-by-side comparison primitive.
 */

const chapter = (file: string, map?: string, extra: Partial<HtmlPageEntry> = {}): HtmlPageEntry => ({
  file: `${file}.html`,
  width: 800,
  height: 1200,
  title: file,
  ...(map ? { map } : {}),
  source: { type: 'project-source', format: 'qmd', file: `${file}.qmd` },
  ...extra,
})

test('a chapter and its deck are independent docs on one map', () => {
  const document = createHtmlDocumentFromPageInfo('course', '/docs/course/', [
    chapter('ch-sampling', 'ch-sampling.qmd', { variant: 'chapter' }),
    chapter('ch-sampling-slides', 'ch-sampling.qmd', { variant: 'slides' }),
  ])

  assert.equal(document.pages.length, 2)
  assert.equal(document.pages[0].tldrawPageId, document.pages[1].tldrawPageId)
  assert.equal(document.pages[0].bounds.x, 0)
  assert.ok(document.pages[1].bounds.x - document.pages[0].bounds.w >= 90_000)
  assert.match(document.pages[1].src, /[?&]_tldaDeck=1&view=scroll$/)
  assert.equal(document.pages[1].meta?.spatialWorldDocument, true)
})

test('loaded solutions retain the exact existing publication identity and master relationship', () => {
  const info: HtmlPageEntry = { file: 'static/book/render-17.html', variant: 'solutions', source: { file: 'homework/homework-bootstrap.qmd' }, width: 1041, height: 1000 }
  const document = createHtmlDocumentFromPageInfo('course', '/site/', [info])
  assert.equal(document.pages[0].file, info.file)
  assert.equal(document.pages[0].variant, 'solutions')
  assert.equal(document.pages[0].source, info.source)
  assert.equal(document.pages[0].src, '/site/static/book/render-17.html')
})

test('an explicit solutions page does not become a fallback slide deck', async () => {
  const { createSlidesDocumentFromPageInfo } = await import('../src/loaders/slidesLoader')
  const document = createSlidesDocumentFromPageInfo('course', '/site/', [{ file: 'static/book/render-17.html', variant: 'solutions', width: 1041, height: 1000 }])
  assert.equal(document.pages.length, 0)
})

test('a slide deck with companion source pages keeps companion documents on the same canvas', async () => {
  const { createSlidesDocumentFromPageInfo } = await import('../src/loaders/slidesLoader')
  const document = createSlidesDocumentFromPageInfo('lecture', '/docs/lecture/', [
    {
      file: 'decks/deck.html',
      variant: 'slides',
      width: 1200,
      height: 700,
      source: { file: 'decks/deck.qmd' },
      slides: [
        { index: 0, indexh: 0, indexv: 0, title: 'One' },
        { index: 1, indexh: 1, indexv: 0, title: 'Two' },
      ],
    },
    {
      file: 'chapters/source.html',
      title: 'Source Notes',
      width: 1041,
      height: 2400,
      source: { file: 'chapters/source.qmd' },
    },
  ])
  assert.equal(document.pages.length, 2)
  assert.equal(document.pages[0].shapeId, 'shape:lecture-deck')
  assert.equal(document.pages[1].shapeId, 'shape:lecture-page-1')
  assert.equal(document.pages[1].file, 'chapters/source.html')
  assert.equal(document.pages[1].meta?.spatialWorldDocument, true)
  assert.ok(document.pages[1].bounds.x >= document.pages[0].bounds.w + 90_000)
})

test('a book deck loads whole: one page, one iframe, slides on slideInfo', () => {
  const document = createHtmlDocumentFromPageInfo('course', '/docs/course/', [
    chapter('one', 'one.qmd', { variant: 'chapter' }),
    chapter('two', 'two.qmd', { variant: 'chapter' }),
    chapter('one-slides', 'one.qmd', {
      variant: 'slides',
      width: 1200,
      height: 700,
      slides: [
        { index: 0, indexh: 0, indexv: 0, title: 'One' },
        { index: 1, indexh: 1, indexv: 0, title: 'Two' },
        { index: 2, indexh: 1, indexv: 1, title: 'Three' },
      ],
    }),
  ])

  // One entry, one page: the per-slide expansion is deleted, so a deck no
  // longer fans out into a page per slide with _tldaH-locked URLs.
  assert.equal(document.pages.length, 3)
  assert.match(document.pages[2].src, /[?&]_tldaDeck=1&view=scroll$/)
  assert.doesNotMatch(document.pages[2].src, /_tldaH=/)
  assert.equal(document.pages[2].source?.file, 'one-slides.qmd')
  assert.equal(document.pages[2].meta?.spatialWorldDocument, true)
  // The address space rides along for the routed presentation to lay out.
  assert.equal(document.slideInfo?.length, 1)
  assert.equal(document.slideInfo?.[0].file, 'one-slides.html')
  assert.equal(document.slideInfo?.[0].slides?.length, 3)
})

test('group still means side-by-side comparison', () => {
  const document = createHtmlDocumentFromPageInfo('comparison', '/docs/comparison/', [
    chapter('paper', undefined, { group: 'versions' }),
    chapter('paper-old', undefined, { group: 'versions' }),
  ])

  assert.equal(document.pages[1].tldrawPageId, document.pages[0].tldrawPageId)
  assert.equal(document.pages[1].bounds.x, document.pages[0].bounds.w + 24)
  assert.equal(document.pages[1].meta, undefined)
})

test('a map is named after its chapter, never after the map key', () => {
  const document = createHtmlDocumentFromPageInfo('course', '/docs/course/', [
    chapter('intro', 'lectures/chapter-sampling.qmd', { title: 'Sampling', variant: 'chapter' }),
    chapter('deck', 'lectures/chapter-sampling.qmd', { title: 'Sampling — slides', variant: 'slides' }),
  ])

  assert.equal(document.pages[0].tldrawPageName, 'Sampling')
  assert.equal(document.pages[1].tldrawPageName, 'Sampling')
})

test("a chapter's map survives a reordering of the book's chapter list", () => {
  const one = chapter('a', 'a.qmd')
  const two = chapter('b', 'b.qmd')
  const forward = createHtmlDocumentFromPageInfo('course', '/docs/course/', [one, two])
  const reversed = createHtmlDocumentFromPageInfo('course', '/docs/course/', [two, one])

  const pageOf = (doc: typeof forward, file: string) =>
    doc.pages.find(page => page.src.includes(file))!.tldrawPageId

  assert.equal(pageOf(forward, 'a.html'), pageOf(reversed, 'a.html'))
  assert.equal(pageOf(forward, 'b.html'), pageOf(reversed, 'b.html'))
  // Including the chapter that moved into first position: a map-keyed document
  // claims no positional page, so there is no default-page slot to move into.
  assert.ok(!forward.pages.some(page => page.tldrawPageId === 'page:page'))
})

test('a deck paired with a chapter is not dropped from the map view', () => {
  const pages = [
    chapter('ch', 'ch.qmd', { variant: 'chapter' }),
    chapter('ch-slides', 'ch.qmd', { variant: 'slides' }),
  ]

  assert.equal(pagesForView(pages, 'html-pages').length, 2)
})

test('a paired deck does not renumber the chapters the ToC navigates by', () => {
  // toc.json numbers entries by position in the chapter list and
  // navigateToPage reads doc.pages[n - 1], so a deck must never land between
  // two chapters.
  const pages = [
    chapter('one', 'one.qmd', { variant: 'chapter' }),
    chapter('two', 'two.qmd', { variant: 'chapter' }),
    chapter('one-slides', 'one.qmd', { variant: 'slides' }),
  ]

  assert.deepEqual(
    pagesForView(pages, 'html-pages').map(page => page.file),
    ['one.html', 'two.html', 'one-slides.html'],
  )
})

test('a deck belonging to no chapter gets its own map in the book', () => {
  const pages = [
    chapter('ch', 'ch.qmd', { variant: 'chapter' }),
    chapter('standalone-slides', 'standalone-slides.qmd', { variant: 'slides' }),
  ]

  const view = pagesForView(pages, 'html-pages')
  assert.deepEqual(view.map(page => page.file), ['ch.html', 'standalone-slides.html'])
})

test('a document whose entries carry no map keeps its positional page ids', () => {
  // The whole of "nothing changes for any non-book project": no builder outside
  // the book path emits `map`, so every one of them lands here.
  const document = createHtmlDocumentFromPageInfo('notes', '/docs/notes/', [
    chapter('one'),
    chapter('two'),
    chapter('three'),
  ])

  assert.deepEqual(
    document.pages.map(page => page.tldrawPageId),
    ['page:page', 'page:notes-ch-1', 'page:notes-ch-2'],
  )
})

test('two group ids that slug alike do not become one map', () => {
  const document = createHtmlDocumentFromPageInfo('course', '/docs/course/', [
    chapter('first', 'a/b.qmd'),
    chapter('second', 'a-b.qmd'),
    chapter('third', 'a/b.qmd'),
  ])

  const [one, two, three] = document.pages.map(page => page.tldrawPageId)
  assert.notEqual(one, two)
  assert.equal(one, three)
})

/**
 * Migration. Re-keying a document's pages leaves its old ones behind empty, and
 * nothing else in the app deletes a TLDraw page.
 */

const sweep = (
  pageIds: string[],
  livePageIds: string[],
  nonEmpty: string[] = [],
) => orphanedDocumentPageIds({
  documentName: 'course',
  pageIds,
  livePageIds: new Set(livePageIds),
  isEmpty: pageId => !nonEmpty.includes(pageId),
})

test('the pages a re-keyed document left behind are swept', () => {
  assert.deepEqual(
    sweep(
      ['page:page', 'page:course-ch-1', 'page:course-map-a-qmd', 'page:course-map-b-qmd'],
      ['page:course-map-a-qmd', 'page:course-map-b-qmd'],
    ),
    ['page:page', 'page:course-ch-1'],
  )
})

test('a page holding anything at all is kept, document or not', () => {
  // The whole reason the zero-annotation window matters: once a page carries
  // someone's work, the migration must leave it alone.
  assert.deepEqual(
    sweep(
      ['page:page', 'page:course-ch-1', 'page:course-map-a-qmd'],
      ['page:course-map-a-qmd'],
      ['page:course-ch-1'],
    ),
    ['page:page'],
  )
})

test('the default page is swept only for a map-keyed document', () => {
  // Positional document: `page:page` is the page it is using, not an orphan,
  // even while one of its other pages genuinely is one.
  assert.deepEqual(
    sweep(
      ['page:page', 'page:course-ch-1', 'page:course-ch-2'],
      ['page:page', 'page:course-ch-2'],
    ),
    ['page:course-ch-1'],
  )
})

test("another document's pages are never swept", () => {
  assert.deepEqual(
    sweep(
      ['page:course-map-a-qmd', 'page:paper--parts-ch-0', 'page:something-else'],
      ['page:course-map-a-qmd'],
    ),
    [],
  )
})

test('the last page standing is never swept', () => {
  // tldraw requires a document to keep one page.
  assert.deepEqual(sweep(['page:course-ch-0'], []), [])
})
