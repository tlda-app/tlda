// A TeX document built in a project of another format (validity-dec01's TeX note
// beside its deck) is served as its page images. Its own `<texBase>-lookup.json`
// now lays source bands over them, so the rendered-page Cmd-click and notes
// anchored to source, which read `data-source-line` on every HTML page, reach its
// source. Before, the page said both were unavailable.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { renderBuiltTexHtml, texSourceBands } from '../server/lib/unbuilt-source-page.mjs'
import { htmlSourceLineElement } from '../src/htmlSourceAnchors.ts'

const lookup = {
  meta: { texFile: 'validity.tex', generated: '', totalLines: 80, inputFiles: ['defs.tex'] },
  lines: {
    12: { page: 1, x: 0, y: 40, content: 'Cornfield' },
    13: { page: 1, x: 0, y: 40, content: 'same baseline' },
    20: { page: 1, x: 0, y: 300, content: 'risk ratio' },
    'defs.tex:4': { page: 2, x: 0, y: 100, content: 'macro' },
    99: { page: 3, x: 0, y: 50, content: 'beyond the document' },
  },
}

test('each page gets one band per baseline, in order, naming its file', () => {
  const bands = texSourceBands(lookup, { sourceFile: 'notes/validity.tex', pages: 2 })
  const page1 = bands.get(1)
  assert.deepEqual(page1.map(b => [b.file, b.line]), [['notes/validity.tex', 12], ['notes/validity.tex', 20]], 'one band per baseline, the earliest line')
  assert.ok(page1[0].start < page1[0].end && page1[0].end === page1[1].start && page1[1].start < page1[1].end, 'bands tile the page')
  assert.deepEqual(bands.get(2).map(b => [b.file, b.line]), [['notes/defs.tex', 4]], 'an input file is placed beside the root')
  assert.equal(bands.has(3), false, 'pages the document does not have get nothing')
})

test('the served page carries the bands the HTML source anchoring and Cmd-click read', () => {
  const html = renderBuiltTexHtml({ title: 'validity', sourceFile: 'notes/validity.tex', texBase: 'validity', pages: 2, lookup })
  const dom = new JSDOM(html)
  const doc = dom.window.document
  assert.equal(doc.querySelector('.tlda-tex-notice'), null, 'no "unavailable" notice')
  assert.equal(doc.body.getAttribute('data-source-file'), 'notes/validity.tex')
  assert.equal(htmlSourceLineElement(doc, 'notes/validity.tex', 'notes/validity.tex', 20)?.getAttribute('data-source-line'), '20')
  assert.equal(htmlSourceLineElement(doc, 'notes/validity.tex', 'notes/defs.tex', 4)?.closest('.tlda-tex-page')?.getAttribute('data-page'), '2')

})

test('without a lookup the page says why there is no source mapping', () => {
  const doc = new JSDOM(renderBuiltTexHtml({ title: 'validity', sourceFile: 'notes/validity.tex', texBase: 'validity', pages: 1 })).window.document
  assert.match(doc.querySelector('.tlda-tex-notice').textContent, /no synctex lookup/)
  assert.equal(doc.querySelectorAll('[data-source-line]').length, 0)
})
