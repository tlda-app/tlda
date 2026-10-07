// clear-compiler-cache.test.mjs — purge removes caches, keeps content.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearCompilerCache } from './clear-compiler-cache.mjs'

function write(root, rel, content = 'x') {
  const full = join(root, rel)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
  return full
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'clear-cache-'))
  // revision content and output: must survive.
  write(root, 'source/_quarto.yml', 'project: {}')
  write(root, 'source/chapters/a.qmd', 'text')
  write(root, 'output/chapters/a.html', 'html')
  // compiler caches at both levels: must go.
  write(root, '_freeze/chapters/a.json', '{}')
  write(root, 'source/_freeze/chapters/a.json', '{}')
  write(root, '.quarto/idx/xrefs.json', '{}')
  write(root, 'source/.quarto/idx/xrefs.json', '{}')
  write(root, 'build-cache/r.rds', 'x')
  write(root, 'source/decks/slides_cache/revealjs/chunk.rdb', 'x')
  write(root, 'source/decks/.slides_cache/revealjs/chunk.rdb', 'x')
  write(root, 'source/a/b/deep_cache/chunk.rdx', 'x')
  return root
}

test('purge deletes caches and keeps output and source content', () => {
  const root = fixture()
  const result = clearCompilerCache(root)
  const paths = result.removed.map(entry => entry.path)
  for (const gone of ['_freeze', 'source/_freeze', '.quarto/idx', 'source/.quarto/idx', 'build-cache',
    'source/decks/slides_cache', 'source/decks/.slides_cache', 'source/a/b/deep_cache']) {
    assert.ok(paths.includes(gone), `expected ${gone} purged, got ${paths.join(',')}`)
    assert.equal(existsSync(join(root, gone)), false, `${gone} still on disk`)
  }
  for (const kept of ['source/_quarto.yml', 'source/chapters/a.qmd', 'output/chapters/a.html']) {
    assert.equal(existsSync(join(root, kept)), true, `${kept} was deleted`)
  }
  assert.ok(result.totalBytes > 0)
  assert.equal(result.dryRun, false)
})

test('dry run reports the same set without deleting', () => {
  const root = fixture()
  const result = clearCompilerCache(root, { dryRun: true })
  assert.equal(result.dryRun, true)
  assert.ok(result.removed.length > 0)
  assert.equal(existsSync(join(root, 'source/decks/slides_cache/revealjs/chunk.rdb')), true)
  assert.equal(existsSync(join(root, '_freeze/chapters/a.json')), true)
})

test('empty project reports nothing, missing dir throws', () => {
  const root = mkdtempSync(join(tmpdir(), 'clear-cache-empty-'))
  const result = clearCompilerCache(root)
  assert.deepEqual(result.removed, [])
  assert.throws(() => clearCompilerCache(join(root, 'nope')), /not a directory/)
  assert.throws(() => clearCompilerCache(''), /needs a project directory/)
})
