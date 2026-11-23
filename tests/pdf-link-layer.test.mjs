import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { extractPdfArtifacts } from '../server/lib/build-pdf.mjs'

// A real PDF with internal links (cross-references, citations) and URI links,
// e.g. a hyperref-built arXiv paper. Not committed: third-party content.
const pdf = process.env.PDF_LINKS_PDF

test('a PDF project\'s rendered pages keep the PDF\'s internal and URI links', {
  skip: !pdf ? 'Requires a real PDF with internal and URI links in PDF_LINKS_PDF' : false,
}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pdf-link-layer-'))
  const host = new JSDOM('').window
  try {
    const manifest = await extractPdfArtifacts({ pdfPath: pdf, outDir: root, target: 'paper',
      project: { sourceFormat: 'pdf', renderer: 'identity', documentFormat: 'paged' } })
    const pages = manifest.pages.map(page => ({
      svg: new host.DOMParser().parseFromString(readFileSync(join(root, page.file), 'utf8'), 'image/svg+xml'),
      words: JSON.parse(readFileSync(join(root, page.textGeometry), 'utf8')).words,
    }))
    const views = new Map()
    pages.forEach((page, index) => {
      for (const view of page.svg.querySelectorAll('view')) {
        assert.ok(!views.has(view.id), `view id ${view.id} is unique across the document`)
        views.set(view.id, index)
      }
    })
    const links = pages.flatMap((page, index) => [...page.svg.querySelectorAll('a')].map(link => ({
      index, words: page.words,
      href: link.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || link.getAttribute('xlink:href') || '',
      rect: Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, Number(link.querySelector('rect')?.getAttribute(key))])),
    })))
    // Internal links take dvisvgm's two forms: `#id` on the same page, and
    // `<target>-page-N.svg#id` for another page, which the viewer resolves
    // after reading that page's anchors.
    const internal = links.map(link => ({ ...link, place: /^(?:paper-page-(\d+)\.svg)?#(.+)$/.exec(link.href) })).filter(link => link.place)
    const external = links.filter(link => /^(https?|mailto):/.test(link.href))
    assert.ok(internal.some(link => link.place[1]), 'the PDF\'s links to other pages are on its pages')
    assert.ok(external.length > 0, 'the PDF\'s URI links are on its pages')
    assert.equal(internal.length + external.length, links.length, 'every link is an internal place or a URI')
    for (const { href, index, place: [, file, id] } of internal) {
      assert.equal(views.get(id), file ? Number(file) - 1 : index, `${href} names a <view> on the page it says`)
    }
    // Placement: a link's rectangle covers printed text of its own page, in the
    // coordinates pdftocairo drew (y downward from the page top).
    const covered = links.filter(({ rect, words }) => words.some(word => {
      const cx = word.x + word.width / 2, cy = word.y + word.height / 2
      return cx >= rect.x && cx <= rect.x + rect.width && cy >= rect.y && cy <= rect.y + rect.height
    }))
    assert.ok(covered.length / links.length > 0.9, `${covered.length} of ${links.length} link rectangles cover a word`)
  } finally {
    host.close(); rmSync(root, { recursive: true, force: true })
  }
})
