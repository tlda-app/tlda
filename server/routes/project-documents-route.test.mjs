import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, createProject, initProjectStore, outputDir } from '../lib/project-store.mjs'
import { writeRootManifests } from '../lib/root-manifests.mjs'

const deckManifest = {
  version: 1, kind: 'tlda-document', source: { format: 'qmd', renderer: 'quarto', root: 'deck.qmd' },
  document: { format: 'slides' }, pages: [{ file: 'deck.html', width: 960, height: 540, source: { file: 'deck.qmd' } }],
  assets: [], sourceMapping: 'none',
  view: { kind: 'slides', capabilities: { presentation: true, sourceMapping: false, searchableText: false } },
}

// A project has no document format: what each root's pages are is the last
// build's fact, read from the build's output, and the record's old fields are
// neither returned nor kept.
test('a project response says what each root is, from its output; the record carries no document format', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-project-documents-route-'))
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => { req.authLevel = 'rw'; next() })
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/projects`
    const project = createProject({ name: 'talk', documentRoots: [{ path: 'deck.qmd', format: 'qmd' }, { path: 'notes.md', format: 'markdown' }] })
    writeRootManifests(outputDir('talk'), project, deckManifest, { paperSize: () => ({ width: 612, height: 792 }) })
    // A record from before: the build facts were stored on it.
    const recordPath = join(root, 'projects', 'talk', 'project.json')
    writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, 'utf8')), documentFormat: 'slides', renderedFormat: 'slides' }))

    const one = await (await fetch(`${base}/talk`)).json()
    assert.deepEqual(one.documents, [
      { root: 'deck.qmd', format: 'qmd', built: true, document: 'slides' },
      { root: 'notes.md', format: 'markdown', built: false, document: null },
    ])
    assert.equal(one.documentFormat, undefined)
    assert.equal(one.renderedFormat, undefined)
    assert.deepEqual([one.sourceFormat, one.renderer], ['qmd', 'quarto'])

    // The listing reads every project's output only when asked to.
    const plain = (await (await fetch(base)).json()).projects.find(p => p.name === 'talk')
    assert.equal(plain.documents, undefined)
    assert.equal(plain.documentFormat, undefined)
    const listed = (await (await fetch(`${base}?include=documents`)).json()).projects.find(p => p.name === 'talk')
    assert.deepEqual(listed.documents, one.documents)

    // One project's unreadable output is named on its own row, not a failed listing.
    writeFileSync(join(outputDir('talk'), 'documents.json'), '{ not json')
    const broken = (await (await fetch(`${base}?include=documents`)).json()).projects.find(p => p.name === 'talk')
    assert.equal(broken.documents, undefined)
    assert.match(broken.documentsError, /^talk: its build output's document index .* could not be read/)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
