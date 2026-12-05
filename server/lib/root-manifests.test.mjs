import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rootManifests, writeRootManifests } from './root-manifests.mjs'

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

test('a root of a second built format is listed with the reason it is not built', () => {
  const { index } = rootManifests(
    rooted(['main.tex', 'svg'], ['scan.pdf', 'pdf']),
    manifest('tex', ['main-page-1.svg'], 'svg-pages', 'main.tex'),
    { paperSize: letter },
  )
  const scan = index.documents.find(d => d.root === 'scan.pdf')
  assert.equal(scan.built, false)
  assert.match(scan.reason, /one manifest per project/)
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
})
