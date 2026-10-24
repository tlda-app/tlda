import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { isGeneratedSvgCompanionPdf } from './shadow-repo.mjs'

test('SVG companion PDFs are generated build inputs, not source scope', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-shadow-scope-'))
  try {
    fs.mkdirSync(path.join(root, 'figures'))
    fs.writeFileSync(path.join(root, 'figures', 'plot.svg'), '<svg/>')

    assert.equal(isGeneratedSvgCompanionPdf('figures/plot.pdf', root), true)
    assert.equal(isGeneratedSvgCompanionPdf('figures/source-only.pdf', root), false)
    assert.equal(isGeneratedSvgCompanionPdf('figures/plot.svg', root), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('versioned copy skips OS metadata and a file that vanished before the copy', async () => {
  const { copyVersionedFiles } = await import('./shadow-repo.mjs')
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-shadow-copy-src-'))
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-shadow-copy-dst-'))
  try {
    fs.mkdirSync(path.join(src, 'homework'))
    fs.writeFileSync(path.join(src, 'homework', 'homework-calibration.qmd'), '# hw\n')
    fs.writeFileSync(path.join(src, 'homework', '._homework-calibration.qmd'), 'appledouble')
    fs.writeFileSync(path.join(src, '.DS_Store'), 'x')
    // Listed in the manifest, gone from disk: the failure was ENOENT lstat on exactly this.
    const scope = ['.DS_Store', 'homework/._homework-calibration.qmd', 'homework/homework-calibration.qmd', 'homework/gone.qmd']
    const { skipped } = await copyVersionedFiles(scope, src, dst)
    assert.deepEqual(skipped, ['homework/gone.qmd'])
    assert.equal(fs.readFileSync(path.join(dst, 'homework', 'homework-calibration.qmd'), 'utf8'), '# hw\n')
    assert.equal(fs.existsSync(path.join(dst, 'homework', '._homework-calibration.qmd')), false)
    assert.equal(fs.existsSync(path.join(dst, '.DS_Store')), false)
  } finally {
    fs.rmSync(src, { recursive: true, force: true })
    fs.rmSync(dst, { recursive: true, force: true })
  }
})

test('OS metadata is not source', async () => {
  const { isSourceFilePath } = await import('../../shared/source-manifest.mjs')
  assert.equal(isSourceFilePath('homework/._homework-calibration.qmd'), false)
  assert.equal(isSourceFilePath('decks/.DS_Store'), false)
})
