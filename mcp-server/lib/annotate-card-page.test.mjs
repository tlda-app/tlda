import test from 'node:test'
import assert from 'node:assert/strict'
import { findRenderedPage, notRenderedError } from './annotate.mjs'

const pages = [
  { file: '_book/index.html', source: { file: 'index.qmd' } },
  { file: 'lectures/Lecture6-prose-slide-0.html', source: { file: 'lectures/Lecture6-prose.qmd' } },
]

test('a named file that is not rendered finds no page, never the first one', () => {
  assert.equal(findRenderedPage(pages, '/Users/x/qtm285-materials/lectures/Lecture6.qmd'), null)
  const message = notRenderedError('qtm285', 'lectures/Lecture6.qmd', pages)
  assert.match(message, /is not a rendered page of "qtm285"/)
  assert.match(message, /lectures\/Lecture6-prose\.qmd/)
})

test('a rendered file is found by its project path, its output, or an absolute checkout path', () => {
  assert.equal(findRenderedPage(pages, 'lectures/Lecture6-prose.qmd'), pages[1])
  assert.equal(findRenderedPage(pages, './_book/index.html'), pages[0])
  assert.equal(findRenderedPage(pages, '/Users/x/qtm285-materials/lectures/Lecture6-prose.qmd'), pages[1])
})
