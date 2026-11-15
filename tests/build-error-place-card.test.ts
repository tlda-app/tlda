// A build error in a file with no synctex table (a failed R chunk in a .qmd)
// resolves to the source-place card chat already opens for a rendered page at
// a line. A TeX error does not: it keeps the synctex path into the ref docview.
import assert from 'node:assert/strict'
import test from 'node:test'

import { buildErrorPlaceCard, pageForSourceFile } from '../src/buildErrorPlace.ts'
import type { HtmlPageEntry } from '../src/loaders/htmlLoader.ts'

const pages: HtmlPageEntry[] = [
  { file: 'index.html', width: 1, height: 1, source: { file: 'index.qmd' } },
  { file: 'decks/chapter-telephone-slides.html', width: 1, height: 1, source: { file: 'decks/chapter-telephone-slides.qmd' } },
]

test("a knitr error names its file by basename; the deck's page is found", () => {
  assert.equal(pageForSourceFile(pages, 'chapter-telephone-slides.qmd')?.file, 'decks/chapter-telephone-slides.html')
  assert.equal(pageForSourceFile(pages, 'decks/chapter-telephone-slides.qmd')?.file, 'decks/chapter-telephone-slides.html')
})

test('a .qmd error opens its page at the line, with the range in the title', () => {
  assert.deepEqual(
    buildErrorPlaceCard({ file: 'chapter-telephone-slides.qmd', line: 21, lineEnd: 83 }, pages, '/docs/deck/'),
    { url: '/docs/deck/decks/chapter-telephone-slides.html', title: 'chapter-telephone-slides.qmd:21-83', line: 21, file: 'decks/chapter-telephone-slides.qmd' },
  )
})

test('a TeX error keeps the synctex path: no card', () => {
  assert.equal(buildErrorPlaceCard({ file: 'main.tex', line: 12 }, pages, '/docs/paper/'), null)
})

test('an error with no line, or a file with no page, opens nothing', () => {
  assert.equal(buildErrorPlaceCard({ file: 'index.qmd' }, pages, '/docs/x/'), null)
  assert.equal(buildErrorPlaceCard({ file: 'elsewhere.qmd', line: 3 }, pages, '/docs/x/'), null)
})
