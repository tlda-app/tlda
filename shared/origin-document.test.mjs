import assert from 'node:assert/strict'
import test from 'node:test'
import { readOriginManifest } from './origin-document.mjs'

const view = kind => ({ kind, capabilities: { presentation: false, sourceMapping: kind === 'svg-pages', searchableText: false } })
const manifest = (root, files, kind = 'svg-pages', format = 'tex') => ({
  version: 1, kind: 'tlda-document', source: { format, renderer: format === 'tex' ? 'latex' : 'markdown', root },
  document: { format: kind === 'html-pages' ? 'html' : 'paged' },
  pages: files.map(file => ({ file, width: 612, height: 792 })), assets: [`${root}.asset`], sourceMapping: 'none', view: view(kind),
})
const reader = files => async path => files[path] ?? null

test('the origin document is the owner format\'s built roots, in declared order, as one manifest', async () => {
  const files = {
    'documents.json': { version: 1, kind: 'tlda-document-index', documents: [
      { root: 'main.tex', format: 'svg', built: true, manifest: 'documents/main.tex.json' },
      { root: 'notes.md', format: 'markdown', built: false, manifest: null },
      { root: 'appendix.tex', format: 'svg', built: true, manifest: 'documents/appendix.tex.json' },
    ] },
    'documents/main.tex.json': manifest('main.tex', ['main-page-1.svg', 'main-page-2.svg']),
    'documents/appendix.tex.json': manifest('appendix.tex', ['appendix-page-1.svg']),
  }
  const origin = await readOriginManifest(reader(files))
  assert.deepEqual(origin.pages.map(page => page.file), ['main-page-1.svg', 'main-page-2.svg', 'appendix-page-1.svg'])
  assert.equal(origin.source.root, 'main.tex')
  assert.deepEqual(origin.assets, ['main.tex.asset', 'appendix.tex.asset'])
  assert.equal(origin.view.kind, 'svg-pages')
})

test('a peer of another format is a column, not part of the origin document', async () => {
  const files = {
    'documents.json': { documents: [
      { root: 'deck.qmd', format: 'qmd', built: true, manifest: 'documents/deck.qmd.json' },
      { root: 'paper.tex', format: 'svg', built: true, manifest: 'documents/paper.tex.json' },
    ] },
    'documents/deck.qmd.json': manifest('deck.qmd', ['deck.html'], 'html-pages', 'qmd'),
    'documents/paper.tex.json': manifest('paper.tex', ['paper-page-1.svg']),
  }
  assert.deepEqual((await readOriginManifest(reader(files))).pages.map(page => page.file), ['deck.html'])
})

test('older output is its project manifest; no output is null; a missing manifest the index names is an error', async () => {
  const stored = manifest('main.tex', ['main-page-1.svg'])
  assert.deepEqual(await readOriginManifest(reader({ 'document-manifest.json': stored })), stored)
  assert.equal(await readOriginManifest(reader({})), null)
  assert.equal(await readOriginManifest(reader({ 'documents.json': { documents: [{ root: 'a.md', format: 'markdown', built: false }] } })), null)
  await assert.rejects(readOriginManifest(reader({ 'documents.json': { documents: [
    { root: 'main.tex', format: 'svg', built: true, manifest: 'documents/main.tex.json' },
  ] } })), /lists main\.tex as built, in documents\/main\.tex\.json, but that manifest is not there/)
})
