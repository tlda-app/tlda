import assert from 'node:assert/strict'
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { collectProjectSourceHashes, splitServerSourcePathsByManifest } from '../cli/lib/source-files.mjs'
import { isGeneratedSourceHistoryPath, isManagedSourcePath, isQuartoRenderOutput, isSourceFilePath, normalizeSourceManifest } from '../shared/source-manifest.mjs'

test('source history excludes the named generated classes and keeps the input exceptions', () => {
  const sources = new Set(['main.qmd', 'notes.md', 'notebook.ipynb', 'reports/paper.tex'])
  const excluded = [
    ...['_book', '_site', '_freeze', '_output', '.quarto', 'main_files', 'main_cache'].flatMap(dir => [`${dir}/result.bin`, `nested/${dir}/result.bin`]),
    'main.html', 'main.pdf', 'notes.html', 'notebook.html',
    ...['pdf', 'aux', 'log', 'out', 'toc', 'bbl', 'blg', 'bcf', 'run.xml', 'lof', 'lot', 'dvi', 'fls', 'fdb_latexmk', 'synctex.gz', 'nav', 'snm', 'vrb'].map(ext => `reports/paper.${ext}`),
  ]
  for (const file of excluded) assert.equal(isGeneratedSourceHistoryPath(file, sources), true, file)
  const kept = ['_extensions/filter/main_files/input.js', '_projects/item/_book/main.qmd', '_quarto.yml',
    '_reader/main.html', '_notes/authored.md', 'authored.csv', 'hand-drawn.svg', 'reference.pdf', 'reference.html', 'notes.pdf', 'notebook.pdf', 'main.qmd']
  for (const file of kept) assert.equal(isGeneratedSourceHistoryPath(file, sources), false, file)
  for (const file of excluded) assert.equal(isGeneratedSourceHistoryPath(file, sources, new Set([file])), false, `declared root ${file}`)
})

test('named Quarto book output directories are render output', () => {
  assert.equal(isQuartoRenderOutput('_book-ctd/lectures/chapter.html', 'index.qmd'), true)
  assert.equal(isQuartoRenderOutput('lectures/chapter.qmd', 'index.qmd'), false)
})

test('the freeze cache is source, because the server renders from it', () => {
  assert.equal(isQuartoRenderOutput('_freeze/lectures/chapter/execute-results/html.json', 'index.qmd'), false)
  assert.equal(isSourceFilePath('_freeze/lectures/chapter/execute-results/html.json', { format: 'qmd', mainFile: 'index.qmd' }), true)
  assert.equal(isQuartoRenderOutput('lectures/_freeze-notes/chapter.qmd', 'index.qmd'), false)
})

test('every other Quarto render directory is still output', () => {
  for (const path of [
    '.quarto/idx/index.json',
    '_site/index.html',
    '_book/index.html',
    '_book-ctd/lectures/chapter.html',
    'lectures/chapter_cache/html/chunk.rdb',
    'lectures/chapter_files/figure-html/plot.svg',
  ]) {
    assert.equal(isQuartoRenderOutput(path, 'index.qmd'), true, path)
  }
})

test('declared main file is source even when its extension is not generic source', () => {
  const qmdBook = { format: 'qmd', mainFile: '_quarto_book.yml' }
  assert.equal(isSourceFilePath('_quarto_book.yml', qmdBook), true)
  assert.deepEqual(normalizeSourceManifest(['_quarto_book.yml'], qmdBook), ['_quarto_book.yml'])
})

test('markdown main file rule does not admit unrelated markdown beside TeX', () => {
  const latex = { format: 'svg', mainFile: 'paper.md' }
  assert.equal(isSourceFilePath('paper.md', latex), true)
  assert.equal(isSourceFilePath('notes.md', latex), false)
  assert.equal(isSourceFilePath('notes.md', { ...latex, referencedRoots: ['notes.md'] }), true)
})

test('declared managed membership is extension-independent while discovery stays conservative', () => {
  const latex = { format: 'svg', mainFile: 'main.tex' }
  for (const path of ['data/model.bin', 'figures/input.pdf', 'assets/extensionless']) {
    assert.equal(isSourceFilePath(path, latex), false)
    assert.equal(isManagedSourcePath(path, latex), true)
  }
  assert.deepEqual(
    normalizeSourceManifest(['data/model.bin', 'figures/input.pdf', 'assets/extensionless'], latex),
    ['assets/extensionless', 'data/model.bin', 'figures/input.pdf'],
  )
  assert.equal(isManagedSourcePath('.git/config', latex), false)
  assert.equal(isManagedSourcePath('main.aux', latex), false)
})

test('qmd batch manifests carry only server paths surviving the final manifest', () => {
  const split = splitServerSourcePathsByManifest(
    { '.mcp.json': 'old', '_quarto_book.yml': 'old', 'lectures/intro.qmd': 'old' },
    ['_quarto_book.yml', 'lectures/intro.qmd'],
  )
  assert.deepEqual(split.survivingServerPaths, ['_quarto_book.yml', 'lectures/intro.qmd'])
  assert.deepEqual(split.staleServerPaths, ['.mcp.json'])
})

test('qmd source scan keeps main yml and skips symlinks outside the source root', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-source-scan-'))
  const outside = mkdtempSync(join(tmpdir(), 'tlda-qmd-source-outside-'))
  writeFileSync(join(root, '_quarto_book.yml'), 'project:\n  type: book\n')
  writeFileSync(join(root, 'chapter.qmd'), '# Chapter\n')
  writeFileSync(join(outside, '.mcp.json'), '{"outside":true}\n')
  symlinkSync(join(outside, '.mcp.json'), join(root, '.mcp.json'))

  const hashes = collectProjectSourceHashes(root, { format: 'qmd', mainFile: '_quarto_book.yml' })
  assert.equal('_quarto_book.yml' in hashes, true)
  assert.equal('chapter.qmd' in hashes, true)
  assert.equal('.mcp.json' in hashes, false)
})
