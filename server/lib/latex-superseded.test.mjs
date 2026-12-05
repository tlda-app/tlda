import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore, outputDir, readProject, sourceDir } from './project-store.mjs'
import { initSyncRooms } from './sync-rooms.mjs'
import { getBuildReporter } from './build-runner.mjs'
import { buildDocument } from './build-document.mjs'

// A LaTeX build that finishes after a newer one was published is discarded
// before it publishes. The boundary must hear that as superseded, not as a
// build that returned no manifest -- which fails the row over good output.
test('a discarded LaTeX build reaches the boundary as superseded', { timeout: 120000 }, async () => {
  const fleetId = process.env.FLEET_ID
  delete process.env.FLEET_ID
  const root = mkdtempSync(join(tmpdir(), 'tlda-latex-superseded-'))
  try {
    await initProjectStore(join(root, 'projects'))
    initSyncRooms(join(root, 'projects'))
    createProject({ name: 'paper', mainFile: 'main.tex', documentRoots: [{ path: 'main.tex', format: 'svg' }] })
    mkdirSync(sourceDir('paper'), { recursive: true })
    writeFileSync(join(sourceDir('paper'), 'main.tex'), '\\documentclass{article}\\begin{document}Paper.\\end{document}\n')
    mkdirSync(outputDir('paper'), { recursive: true })
    // A newer build (acceptSeq 5) is already published.
    writeFileSync(join(outputDir('paper'), 'build.stamp'), '5')
    const result = await buildDocument(await readProject('paper'),
      { name: 'paper', sourceRevision: null, acceptSeq: 1, reporter: getBuildReporter(), log: () => {} })
    assert.equal(result.disposition, 'superseded')
  } finally {
    await closeProjectStore?.()
    if (fleetId !== undefined) process.env.FLEET_ID = fleetId
    rmSync(root, { recursive: true, force: true })
  }
})
