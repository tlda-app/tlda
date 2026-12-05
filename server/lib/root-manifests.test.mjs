import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDocumentSummaries, readProjectDocuments, rootManifests, servedViewFormat, writeRootManifests } from './root-manifests.mjs'
import { writeDocumentManifest } from './document-manifest.mjs'

const view = kind => ({ kind, capabilities: { presentation: kind === 'slides', sourceMapping: kind === 'svg-pages', searchableText: false } })
const manifest = (format, pages, kind, root) => ({
  version: 1, kind: 'tlda-document', source: { format, renderer: 'x', ...(root ? { root } : {}) },
  document: { format: kind === 'slides' ? 'slides' : 'paged' }, pages: pages.map(p => typeof p === 'string' ? { file: p, width: 612, height: 792 } : { width: 612, height: 792, ...p }),
  assets: [], sourceMapping: 'none', view: view(kind),
})
const rooted = (...roots) => ({ documentRoots: roots.map(([path, format]) => ({ path, format })) })
const letter = () => ({ width: 612, height: 792 })

test('a multi-target LaTeX build splits by each root\'s page prefix', () => {
  const { index, manifests } = rootManifests(
    rooted(['main.tex', 'svg'], ['appendix.tex', 'svg'], ['notes.md', 'markdown']),
    manifest('tex', ['main-page-1.svg', 'main-page-2.svg', 'appendix-page-1.svg'], 'svg-pages', 'main.tex'),
    { paperSize: letter },
  )
  assert.deepEqual(manifests.get('main.tex').pages.map(p => p.file), ['main-page-1.svg', 'main-page-2.svg'])
  assert.equal(manifests.get('appendix.tex').source.root, 'appendix.tex')
  assert.deepEqual(manifests.get('appendix.tex').pages.map(p => p.file), ['appendix-page-1.svg'])
  assert.deepEqual(index.documents.map(d => [d.root, d.built, d.manifest ?? d.reason]), [
    ['main.tex', true, 'documents/main.tex.json'],
    ['appendix.tex', true, 'documents/appendix.tex.json'],
    ['notes.md', false, 'served from source on request'],
  ])
  assert.equal(index.unassignedPages, undefined)
})

test('a deck owns its pages by source, and a TeX paper built beside it gets its own manifest', () => {
  const { index, manifests } = rootManifests(
    rooted(['deck.qmd', 'qmd'], ['paper.tex', 'svg']),
    manifest('qmd', [{ file: 'deck.html', source: { file: 'deck.qmd' } }], 'slides', 'deck.qmd'),
    { otherTexTargets: [{ mainFile: 'paper.tex', texBase: 'paper', pages: 2 }], paperSize: letter },
  )
  assert.equal(manifests.get('deck.qmd').view.kind, 'slides')
  const paper = manifests.get('paper.tex')
  assert.equal(paper.view.kind, 'svg-pages')
  assert.equal(paper.view.capabilities.sourceMapping, false)
  assert.deepEqual(paper.pages.map(p => p.file), ['paper-page-1.svg', 'paper-page-2.svg'])
  assert.deepEqual(index.documents.map(d => d.built), [true, true])
})

test('a root no build renders is listed with the reason it is not built', () => {
  // A PDF beside a paper is extracted when first viewed.
  const pdf = rootManifests(
    rooted(['main.tex', 'svg'], ['scan.pdf', 'pdf']),
    manifest('tex', ['main-page-1.svg'], 'svg-pages', 'main.tex'),
    { paperSize: letter },
  ).index.documents.find(d => d.root === 'scan.pdf')
  assert.deepEqual([pdf.built, pdf.reason], [false, 'pages extracted on first view'])
  // An HTML page beside a Quarto deck is outside the build that writes the project's manifest.
  const page = rootManifests(
    rooted(['deck.qmd', 'qmd'], ['page.html', 'html']),
    manifest('qmd', [{ file: 'deck.html', source: { file: 'deck.qmd' } }], 'slides', 'deck.qmd'),
    { paperSize: letter },
  ).index.documents.find(d => d.root === 'page.html')
  assert.equal(page.built, false)
  assert.match(page.reason, /one manifest per project/)
})

test('pages no root can claim are listed, not dropped', () => {
  const { index, manifests } = rootManifests(
    rooted(['a.md', 'markdown'], ['b.md', 'markdown']),
    manifest('md', [{ file: 'a.html', source: { file: 'a.md' } }, 'index.html'], 'html-pages', 'a.md'),
    { paperSize: letter },
  )
  assert.deepEqual([...manifests.keys()], ['a.md'])
  assert.deepEqual(index.unassignedPages, ['index.html'])
})

test('writing replaces the previous build\'s manifests and never leaves the output', () => {
  const out = mkdtempSync(join(tmpdir(), 'root-manifests-'))
  try {
    mkdirSync(join(out, 'documents'), { recursive: true })
    writeFileSync(join(out, 'documents', 'removed.tex.json'), '{}')
    const index = writeRootManifests(out,
      rooted(['sub/main.tex', 'svg'], ['../escape.tex', 'svg']),
      manifest('tex', ['main-page-1.svg'], 'svg-pages', 'sub/main.tex'),
      { paperSize: letter })
    assert.equal(existsSync(join(out, 'documents', 'removed.tex.json')), false)
    assert.equal(JSON.parse(readFileSync(join(out, 'documents', 'sub', 'main.tex.json'), 'utf8')).source.root, 'sub/main.tex')
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'documents.json'), 'utf8')), index)
    assert.equal(index.documents.find(d => d.root === '../escape.tex').reason, 'the root path leaves the project')
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('pages follow the roots, not the manifest labels a stale record format wrote', () => {
  const { manifests } = rootManifests(
    { format: 'qmd', ...rooted(['main.tex', 'svg']) },
    manifest('qmd', ['main-page-1.svg'], 'svg-pages', 'main.tex'),
    { paperSize: letter },
  )
  assert.deepEqual(manifests.get('main.tex').pages.map(p => p.file), ['main-page-1.svg'])
  // Labelled from the root and the builder's view, not the record.
  assert.deepEqual(manifests.get('main.tex').source, { format: 'tex', renderer: 'latex', root: 'main.tex' })
  assert.equal(manifests.get('main.tex').document.format, 'paged')
})

test('a deck root is labelled slides, a Beamer view is slides, a chapter is html', () => {
  const deck = rootManifests(rooted(['deck.qmd', 'qmd']),
    manifest('qmd', [{ file: 'deck.html', source: { file: 'deck.qmd' } }], 'slides', 'deck.qmd'), { paperSize: letter }).manifests.get('deck.qmd')
  assert.deepEqual([deck.source.format, deck.source.renderer, deck.document.format], ['qmd', 'quarto', 'slides'])
  const beamerManifest = manifest('tex', ['talk-page-1.svg'], 'svg-pages', 'talk.tex')
  beamerManifest.view.capabilities.presentation = true
  assert.equal(rootManifests(rooted(['talk.tex', 'svg']), beamerManifest, { paperSize: letter }).manifests.get('talk.tex').document.format, 'slides')
  const chapter = rootManifests(rooted(['ch.qmd', 'qmd']),
    manifest('qmd', [{ file: 'ch.html', source: { file: 'ch.qmd' } }], 'html-pages', 'ch.qmd'), { paperSize: letter }).manifests.get('ch.qmd')
  assert.equal(chapter.document.format, 'html')
})

test('reading: the per-root documents with the owner marked, and older output as one owned document', () => {
  const out = mkdtempSync(join(tmpdir(), 'root-manifests-read-'))
  try {
    const old = manifest('tex', ['main-page-1.svg'], 'svg-pages', 'main.tex')
    writeDocumentManifest(out, old)
    assert.deepEqual(readProjectDocuments(out).map(d => [d.root, d.owner, d.manifest.pages.length]), [['main.tex', true, 1]])
    writeRootManifests(out, rooted(['deck.qmd', 'qmd'], ['paper.tex', 'svg']),
      manifest('qmd', [{ file: 'deck.html', source: { file: 'deck.qmd' } }], 'slides', 'deck.qmd'),
      { otherTexTargets: [{ mainFile: 'paper.tex', texBase: 'paper', pages: 1 }], paperSize: letter })
    assert.deepEqual(readProjectDocuments(out).map(d => [d.root, d.owner, d.manifest.view.kind]),
      [['deck.qmd', true, 'slides'], ['paper.tex', false, 'svg-pages']])
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('in a mixed TeX build each root is a deck or a paper by its own source, and the index says which', () => {
  // The build ran with the Beamer adapter (a presentation view) because one
  // root is a deck; the paper beside it stays a paper.
  const built = manifest('tex', ['talk-page-1.svg', 'paper-page-1.svg'], 'svg-pages', 'talk.tex')
  built.view.capabilities.presentation = true
  const { index, manifests } = rootManifests(rooted(['talk.tex', 'svg'], ['paper.tex', 'svg']), built,
    { paperSize: letter, slidesRoots: new Set(['talk.tex']) })
  assert.deepEqual([manifests.get('talk.tex').document.format, manifests.get('talk.tex').view.capabilities.presentation], ['slides', true])
  assert.deepEqual([manifests.get('paper.tex').document.format, manifests.get('paper.tex').view.capabilities.presentation], ['paged', false])
  assert.deepEqual(index.documents.map(d => [d.root, d.document]), [['talk.tex', 'slides'], ['paper.tex', 'paged']])
  // A TeX peer beside another owner is labelled by its own source too.
  const peer = rootManifests(rooted(['deck.qmd', 'qmd'], ['talk.tex', 'svg']),
    manifest('qmd', [{ file: 'deck.html', source: { file: 'deck.qmd' } }], 'slides', 'deck.qmd'),
    { otherTexTargets: [{ mainFile: 'talk.tex', texBase: 'talk', pages: 1 }], paperSize: letter, slidesRoots: new Set(['talk.tex']) })
  assert.equal(peer.manifests.get('talk.tex').document.format, 'slides')
  assert.equal(peer.manifests.get('talk.tex').view.capabilities.presentation, true)
})

test('document summaries read every generation of output: index, index without document, project manifest, none', async () => {
  const out = mkdtempSync(join(tmpdir(), 'root-manifests-summaries-'))
  try {
    assert.deepEqual(await readDocumentSummaries(out), [])
    writeDocumentManifest(out, manifest('qmd', [{ file: 'deck.html' }], 'slides', 'deck.qmd'))
    assert.deepEqual(await readDocumentSummaries(out), [{ root: 'deck.qmd', built: true, document: 'slides' }])
    writeRootManifests(out, rooted(['deck.qmd', 'qmd'], ['notes.md', 'markdown']),
      manifest('qmd', [{ file: 'deck.html', source: { file: 'deck.qmd' } }], 'slides', 'deck.qmd'), { paperSize: letter })
    const current = [
      { root: 'deck.qmd', format: 'qmd', built: true, document: 'slides' },
      { root: 'notes.md', format: 'markdown', built: false, document: null },
    ]
    assert.deepEqual(await readDocumentSummaries(out), current)
    // An index written before entries carried `document` is answered from the root's manifest.
    const indexPath = join(out, 'documents.json')
    const index = JSON.parse(readFileSync(indexPath, 'utf8'))
    for (const entry of index.documents) delete entry.document
    writeFileSync(indexPath, JSON.stringify(index))
    assert.deepEqual(await readDocumentSummaries(out), current)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('a served Quarto page is shown as its own document is: a deck, its assets, or a page', () => {
  const out = mkdtempSync(join(tmpdir(), 'root-manifests-view-'))
  try {
    writeRootManifests(out, rooted(['deck.qmd', 'qmd']),
      manifest('qmd', [{ file: 'deck.html', source: { file: 'deck.qmd' } }], 'slides', 'deck.qmd'), { paperSize: letter })
    assert.equal(servedViewFormat(out, 'deck.html', 'qmd'), 'slides')
    // A deck's asset is no page of it, and is shown as the deck is.
    assert.equal(servedViewFormat(out, '_assets/reader.html', 'qmd'), 'slides')
    writeRootManifests(out, rooted(['ch.qmd', 'qmd']),
      manifest('qmd', [{ file: 'ch.html', source: { file: 'ch.qmd' } }], 'html-pages', 'ch.qmd'), { paperSize: letter })
    assert.equal(servedViewFormat(out, 'ch.html', 'qmd'), 'html')
    // Every other owner format is shown as itself; no output reads no file.
    assert.equal(servedViewFormat(join(out, 'nowhere'), 'index.html', 'markdown'), 'markdown')
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})
