import assert from 'node:assert/strict'
import test from 'node:test'
import { markdownTocForSource, renderMarkdownColumnHtml } from '../server/lib/build-markdown.mjs'

// A ToC row scrolls the page to the element whose id is the row's anchor. A
// row naming an id the rendered page does not carry scrolls every row to the
// same place.
test('every markdown ToC anchor is an id the rendered page carries', () => {
  const source = [
    '---',
    'title: Notes',
    '---',
    '# Documentation map',
    '',
    'Intro.',
    '',
    '## User documentation',
    '',
    'Text.',
    '',
    '## Operator reference {#ops}',
    '',
    'More.',
    '',
    'Setext heading',
    '--------------',
    '',
  ].join('\n')
  const html = renderMarkdownColumnHtml({ source, title: 'Notes' })
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]))
  const toc = markdownTocForSource(source, 1)
  assert.deepEqual(toc.map(row => row.title), ['Documentation map', 'User documentation', 'Operator reference', 'Setext heading'])
  for (const row of toc) assert.ok(ids.has(row.anchor), `ToC row "${row.title}" names #${row.anchor}, which the page does not carry`)
  assert.equal(toc[2].anchor, 'ops', 'an explicit heading id is kept')
})
