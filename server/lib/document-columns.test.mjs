import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'tlda-doc-columns-'))
const projectsDir = join(root, 'projects')

const { initProjectStore, closeProjectStore } = await import('./project-store.mjs')
await initProjectStore(projectsDir)
const { listLazyMarkdownColumns, undeclaredMarkdownPage } = await import('./document-columns.mjs')

function seedSource(name, files) {
  const srcDir = join(projectsDir, name, 'source')
  mkdirSync(srcDir, { recursive: true })
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(srcDir, rel.slice(0, rel.lastIndexOf('/') + 1)), { recursive: true })
    writeFileSync(join(srcDir, rel), text)
  }
  return srcDir
}

test('a markdown project serves its main file lazily with no build artifact on disk', async () => {
  const srcDir = seedSource('md-probe', { 'README.md': '# Title\n\nBody.\n' })
  const columns = await listLazyMarkdownColumns('md-probe', {
    project: { documentRoots: [{ path: 'README.md', format: 'markdown' }] },
    srcDir,
  })
  assert.deepEqual(columns.map(c => c.file), ['index.html'])
})

test('a main file that does not exist is not lazily served', async () => {
  const srcDir = seedSource('md-missing', {})
  const columns = await listLazyMarkdownColumns('md-missing', {
    project: { documentRoots: [{ path: 'README.md', format: 'markdown' }] },
    srcDir,
  })
  assert.deepEqual(columns, [])
})

test('a tex project serves its markdown roots but not its main document or tex roots', async () => {
  const srcDir = seedSource('tex-probe', {
    'main.tex': '\\documentclass{article}\n',
    'notes.md': '# Notes\n',
    'chapter.tex': 'text\n',
  })
  const columns = await listLazyMarkdownColumns('tex-probe', {
    project: {
      format: 'tex',
      mainFile: 'main.tex',
      documentRoots: [
        { path: 'notes.md', format: 'markdown' },
        { path: 'chapter.tex', format: 'tex' },
      ],
    },
    srcDir,
  })
  assert.deepEqual(columns.map(c => c.file), ['notes.html'])
})

test('a tex project serves a markdown part from its parts manifest', async () => {
  const srcDir = seedSource('tex-parts', { 'main.tex': '\\documentclass{article}\n' })
  mkdirSync(join(projectsDir, 'tex-parts', '.tlda'), { recursive: true })
  mkdirSync(join(projectsDir, 'tex-parts', 'parts'), { recursive: true })
  writeFileSync(join(projectsDir, 'tex-parts', 'parts', 'scratch.md'), '# Scratch\n')
  writeFileSync(
    join(projectsDir, 'tex-parts', '.tlda', 'parts.json'),
    JSON.stringify({ parts: [{ id: 'p1', path: 'parts/scratch.md' }] }),
  )
  const columns = await listLazyMarkdownColumns('tex-parts', {
    project: { format: 'tex', mainFile: 'main.tex' },
    srcDir,
  })
  assert.deepEqual(columns.map(c => c.file), ['parts/scratch.html'])
  const requested = await listLazyMarkdownColumns('tex-parts', {
    project: { format: 'tex', mainFile: 'main.tex' }, srcDir, outputFile: 'parts/scratch.html',
  })
  assert.deepEqual(requested.map(column => column.file), ['parts/scratch.html'])
})

test('an unknown project serves nothing lazily', async () => {
  assert.deepEqual(await listLazyMarkdownColumns('no-such-project', { project: null }), [])
})

test('a requested page excludes unrelated Markdown roots and included files', async () => {
  const srcDir = seedSource('deck-page', {
    'decks/slides.qmd': '# Deck\n',
    'notes.md': '# Notes\n\n{{< include included.md >}}\n',
    'included.md': 'Included content.\n',
    'upper.MD': '# Uppercase extension\n',
  })
  const project = {
    format: 'qmd', mainFile: 'decks/slides.qmd',
    documentRoots: ['decks/slides.qmd', 'notes.md', 'upper.MD'],
  }
  assert.deepEqual(await listLazyMarkdownColumns('deck-page', {
    project, srcDir, outputFile: 'decks/slides.html',
  }), [])
  const roots = await listLazyMarkdownColumns('deck-page', { project, srcDir, outputFile: 'notes.html' })
  assert.deepEqual(roots.map(column => column.file), ['notes.html'])
  assert.deepEqual(await listLazyMarkdownColumns('deck-page', {
    project, srcDir, outputFile: 'included.html',
  }), [])
  const uppercase = await listLazyMarkdownColumns('deck-page', {
    project, srcDir, outputFile: 'upper.html',
  })
  assert.deepEqual(uppercase.map(column => column.file), ['upper.html'])
})

test('an existing undeclared Markdown page gets an explicit refusal without reading its contents', async () => {
  const srcDir = seedSource('unlisted-notes', {
    'main.tex': '\\documentclass{article}\n',
    'notes/old.MD': 'Unlisted note.\n',
    'outline.md': '# Declared outline\n',
  })
  const project = { format: 'svg', mainFile: 'main.tex', documentRoots: ['main.tex', 'outline.md'] }
  assert.deepEqual(await undeclaredMarkdownPage('unlisted-notes', 'notes/old.html', { project, srcDir }), {
    error: 'notes/old.MD exists in project "unlisted-notes"\'s source tree, but is not reached as a document by its declared roots.',
    code: 'DOCUMENT_NOT_DECLARED', project: 'unlisted-notes', sourceFile: 'notes/old.MD',
  })
  for (const outputFile of ['absent.html', 'outline.html', '../notes/old.html', '/notes/old.html', 'main.pdf']) {
    assert.equal(await undeclaredMarkdownPage('unlisted-notes', outputFile, { project, srcDir }), null)
  }
  assert.equal(await undeclaredMarkdownPage('unlisted-notes', 'notes/old.html', {
    project: { ...project, documentRoots: ['outline.md'] }, srcDir,
  }), null)
})

test.after(async () => {
  // The store opens a database client; without closing it `node --test` never
  // exits and the suite reads as a hang rather than a failure.
  await closeProjectStore()
  rmSync(root, { recursive: true, force: true })
})
