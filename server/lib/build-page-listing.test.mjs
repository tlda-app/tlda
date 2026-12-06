import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDocument } from './build-document.mjs'
import { closeProjectStore, createProject, initProjectStore, outputDir } from './project-store.mjs'

const view = kind => ({ kind, capabilities: { presentation: false, sourceMapping: false, searchableText: false } })
const pages = [{ file: 'notes.html', width: 800, height: 1000, title: 'Notes' }, { file: 'more.html', width: 800, height: 1000, title: 'More' }]

// The project's page listing is written once, by the build boundary, from the
// build's manifest -- before the version, which reads it.
test('the build boundary writes the page listing from the manifest, before the version; a LaTeX build writes none', async () => {
  const root = mkdtempSync(join(tmpdir(), 'build-page-listing-'))
  try {
    await initProjectStore(root)
    const run = async (name, roots, manifest) => {
      const project = createProject({ name, documentRoots: roots })
      let atVersion = null
      await buildDocument(project, { name, reporter: {} }, {
        adapter: { id: 'stub', build: async () => ({ manifest }) },
        versioner: async () => { atVersion = existsSync(join(outputDir(name), 'page-info.json')) ? JSON.parse(readFileSync(join(outputDir(name), 'page-info.json'), 'utf8')) : null },
        rootWriter: () => {}, finalizer: async () => {}, completer: () => {},
      })
      return atVersion
    }
    const notes = { version: 1, kind: 'tlda-document', source: { format: 'md', renderer: 'markdown' }, document: { format: 'html' }, pages, assets: [], sourceMapping: 'none', view: view('html-pages') }
    assert.deepEqual(await run('notes', [{ path: 'notes.md', format: 'markdown' }, { path: 'more.md', format: 'markdown' }], notes), pages)
    const paper = { ...notes, source: { format: 'tex', renderer: 'latex' }, pages: [{ file: 'main-page-1.svg', width: 612, height: 792 }], view: view('svg-pages') }
    assert.equal(await run('paper', [{ path: 'main.tex', format: 'svg' }], paper), null)
  } finally {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
