import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'tlda-doc-columns-'))
const projectsDir = join(root, 'projects')

const { initProjectStore, closeProjectStore } = await import('./project-store.mjs')
await initProjectStore(projectsDir)
const { listLazyMarkdownColumns } = await import('./document-columns.mjs')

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
    project: { format: 'markdown', mainFile: 'README.md' },
    srcDir,
  })
  assert.deepEqual(columns.map(c => c.file), ['index.html'])
})

test('a main file that does not exist is not lazily served', async () => {
  const srcDir = seedSource('md-missing', {})
  const columns = await listLazyMarkdownColumns('md-missing', {
    project: { format: 'markdown', mainFile: 'README.md' },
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
})

test('an unknown project serves nothing lazily', async () => {
  assert.deepEqual(await listLazyMarkdownColumns('no-such-project', { project: null }), [])
})

test.after(async () => {
  // The store opens a database client; without closing it `node --test` never
  // exits and the suite reads as a hang rather than a failure.
  await closeProjectStore()
  rmSync(root, { recursive: true, force: true })
})
