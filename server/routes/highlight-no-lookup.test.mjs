/**
 * Text-anchored highlights are placed through a LaTeX build's synctex lookup.
 * A Quarto deck or chapter has none, so a text highlight there must be refused
 * at once and say why, not answer "Could not compute highlight position".
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import projectRoutes from './projects.mjs'
import { closeProjectStore, createProject, initProjectStore } from '../lib/project-store.mjs'
import { initSyncRooms, closeAllRooms } from '../lib/sync-rooms.mjs'
import { NO_SOURCE_LOOKUP_MESSAGE } from '../../shared/source-lookup.mjs'

test('a text highlight on a document with no source lookup is refused at once, naming why', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-highlight-no-lookup-'))
  const projectsDir = join(root, 'projects')
  const app = express()
  app.use(express.json())
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  try {
    await initProjectStore(projectsDir)
    initSyncRooms(projectsDir, { evictIdleRooms: false })
    createProject({ name: 'quarto-deck', title: 'Quarto deck', renderer: 'quarto', documentRoots: [{ path: 'decks/deck.qmd', format: 'qmd' }] })
    createProject({ name: 'latex-paper', title: 'LaTeX paper', renderer: 'latex', documentRoots: [{ path: 'main.tex', format: 'svg' }] })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const highlight = (project) => fetch(`${base}/api/projects/${project}/highlight`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Choose your prime.', startLine: 70 }),
    })

    const deck = await highlight('quarto-deck')
    assert.equal(deck.status, 422)
    assert.equal((await deck.json()).error, NO_SOURCE_LOOKUP_MESSAGE)

    // A LaTeX project still goes down the lookup path; here it has no source file.
    const paper = await highlight('latex-paper')
    assert.notEqual(paper.status, 422)
    assert.notEqual((await paper.json()).error, NO_SOURCE_LOOKUP_MESSAGE)
  } finally {
    server.closeAllConnections?.()
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    closeAllRooms()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
