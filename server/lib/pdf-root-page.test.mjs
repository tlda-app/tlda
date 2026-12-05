// A PDF root beside a project's own document is its own page: listed as a lazy
// column at `<path>.html`, its pages extracted once per content and served
// from the output by relative address.
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { markdownColumnFileForSource, peerPdfColumns, peerPdfRootPaths } from './document-columns.mjs'
import { pdfRootPages, renderPdfRootHtml } from './pdf-root-page.mjs'
import { pdfDocumentPath } from './build-pdf.mjs'
import { buildFormatOf } from '../../shared/document-roots.mjs'

const SAMPLE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bracket-test.pdf')

test('a PDF root is its own page beside another owner, and the build\'s own when PDF owns it', async () => {
  const project = { documentRoots: [{ path: 'main.tex', format: 'svg' }, { path: 'refs/reading.pdf', format: 'pdf' }] }
  assert.deepEqual(peerPdfRootPaths(project), ['refs/reading.pdf'])
  assert.deepEqual(peerPdfRootPaths({ documentRoots: [{ path: 'paper.pdf', format: 'pdf' }] }), [], 'a PDF project builds its own PDF')
  assert.equal(markdownColumnFileForSource('refs/reading.pdf'), 'refs/reading.pdf.html')
  const srcDir = mkdtempSync(join(tmpdir(), 'tlda-pdf-root-src-'))
  try {
    assert.deepEqual(await peerPdfColumns('p', { project, srcDir }), [], 'a declared PDF not in source has no page')
    mkdirSync(join(srcDir, 'refs'))
    cpSync(SAMPLE, join(srcDir, 'refs/reading.pdf'))
    const [column] = await peerPdfColumns('p', { project, srcDir, outputFile: 'refs/reading.pdf.html' })
    assert.deepEqual([column.format, column.sourceFile, column.file], ['pdf', 'refs/reading.pdf', 'refs/reading.pdf.html'])
  } finally {
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test('the pages are extracted once per content and addressed relative to the page', async () => {
  const outputDir = mkdtempSync(join(tmpdir(), 'tlda-pdf-root-out-'))
  try {
    const bytes = readFileSync(SAMPLE)
    const first = await pdfRootPages({ outputDir, pdfPath: SAMPLE, bytes })
    assert.ok(first.pages.length >= 1)
    const dir = join(outputDir, first.prefix)
    for (const page of first.pages) assert.ok(existsSync(join(dir, page.file)), `${page.file} extracted`)
    const again = await Promise.all([pdfRootPages({ outputDir, pdfPath: SAMPLE, bytes }), pdfRootPages({ outputDir, pdfPath: SAMPLE, bytes })])
    assert.deepEqual(again.map(result => result.prefix), [first.prefix, first.prefix])
    assert.deepEqual(readdirSync(join(outputDir, '_assets', 'pdf-roots')), [first.hash], 'one extraction, no partial left behind')
    const html = renderPdfRootHtml({ title: 'reading.pdf', sourceFile: 'refs/reading.pdf', pages: first.pages, prefix: first.prefix })
    assert.match(html, new RegExp(`src="\\.\\./${first.prefix}/page-page-1\\.svg"|src="\\.\\./${first.prefix}/${first.pages[0].file}"`))
    assert.equal((html.match(/class="tlda-pdf-page"/g) || []).length, first.pages.length)
  } finally {
    rmSync(outputDir, { recursive: true, force: true })
  }
})

test('a PDF beside Markdown is a page of its own, and Markdown keeps the build', async () => {
  const project = { mainFile: 'index.md', documentRoots: [{ path: 'index.md', format: 'markdown' }, { path: 'reading.pdf', format: 'pdf' }] }
  assert.equal(buildFormatOf(project), 'markdown', 'adding a PDF does not hand a Markdown project to the PDF builder')
  assert.deepEqual(peerPdfRootPaths(project), ['reading.pdf'])
  const srcDir = mkdtempSync(join(tmpdir(), 'tlda-pdf-beside-md-'))
  try {
    cpSync(SAMPLE, join(srcDir, 'reading.pdf'))
    const [column] = await peerPdfColumns('p', { project, srcDir, outputFile: 'reading.pdf.html' })
    assert.deepEqual([column.format, column.file], ['pdf', 'reading.pdf.html'])
  } finally {
    rmSync(srcDir, { recursive: true, force: true })
  }
  assert.equal(buildFormatOf({ documentRoots: [{ path: 'paper.pdf', format: 'pdf' }] }), 'pdf', 'a PDF-only project is still built as a PDF')
})

test('a PDF-owned build reads its PDF from the declared roots when the main file is not one', () => {
  assert.equal(pdfDocumentPath({ documentRoots: [{ path: 'paper.pdf', format: 'pdf' }] }), 'paper.pdf')
  assert.equal(pdfDocumentPath({ mainFile: 'paper.pdf', documentRoots: [] }), null, 'a main file is not a root')
  assert.equal(pdfDocumentPath({ mainFile: 'notes.lean', documentRoots: [{ path: 'notes.lean', format: 'lean' }, { path: 'scans/paper.pdf', format: 'pdf' }] }), 'scans/paper.pdf')
  assert.equal(pdfDocumentPath({ mainFile: 'index.md', documentRoots: [{ path: 'index.md', format: 'markdown' }] }), null)
})
