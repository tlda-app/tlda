import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { SEED_MARKER, cacheFromInstance, cacheFromInstanceAsync, readSeedMarker, reconcileCache } from './build-executor-cache.mjs'
import { materializeBuildInstance } from './build-instance.mjs'

const CHUNK_HASH = 'opener-randomized-plot-2_0123456789abcdef0123456789abcdef'

function populateRenderedInstance(instanceProject, {
  cacheDir = 'decks/nsw-precision-nov05_cache/revealjs',
  cacheEntry = `${CHUNK_HASH}.rdb`,
  cacheBytes = 'knitr-lazy-load-rdb-v1',
  figureDir = 'decks/nsw-precision-nov05_files/figure-revealjs',
  figureFile = 'opener-randomized-plot-2-1.svg',
  figureBytes = '<svg>cached-plot</svg>',
  pageFile = 'decks/nsw-precision-nov05.html',
} = {}) {
  mkdirSync(join(instanceProject, 'source', cacheDir), { recursive: true })
  writeFileSync(join(instanceProject, 'source', cacheDir, cacheEntry), cacheBytes)
  mkdirSync(join(instanceProject, 'source', '.quarto', 'idx'), { recursive: true })
  writeFileSync(join(instanceProject, 'source', '.quarto', 'idx', 'index.json'), '{"idx":1}')
  mkdirSync(join(instanceProject, '_freeze'), { recursive: true })
  writeFileSync(join(instanceProject, '_freeze', 'state.json'), '{"freeze":1}')
  mkdirSync(join(instanceProject, 'output', figureDir), { recursive: true })
  writeFileSync(join(instanceProject, 'output', figureDir, figureFile), figureBytes)
  writeFileSync(
    join(instanceProject, 'output', pageFile),
    `<!doctype html><html><body><img src="nsw-precision-nov05_files/figure-revealjs/${figureFile}"></body></html>`,
  )
  writeFileSync(join(instanceProject, 'output', 'relevant-files.json'), '["decks/nsw-precision-nov05.qmd"]')
}

test('reconcileCache keeps warm state when publishedHead matches the seed marker', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-executor-cache-warm-'))
  try {
    const workspace = join(root, 'workspace')
    const produced = join(root, 'produced')
    populateRenderedInstance(produced)
    cacheFromInstance(workspace, produced, 'rev-111111111111')

    const status = reconcileCache(workspace, 'rev-111111111111')
    assert.equal(status.warm, true)
    assert.deepEqual(status.knitrCacheKept, ['decks/nsw-precision-nov05'])
    assert.equal(readSeedMarker(workspace)?.revision, 'rev-111111111111')
    assert.equal(existsSync(join(workspace, 'output', 'decks/nsw-precision-nov05.html')), true)
    assert.equal(existsSync(join(workspace, 'source', '.quarto', 'idx', 'index.json')), true)
    assert.equal(
      readFileSync(join(workspace, 'source', 'decks/nsw-precision-nov05_cache/revealjs', `${CHUNK_HASH}.rdb`), 'utf8'),
      'knitr-lazy-load-rdb-v1',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('reconcileCache preserves knitr *_cache and paired figure companions across publishedHead advances while clearing stale CACHED_ITEMS', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-executor-cache-advance-'))
  let instance = null
  try {
    const workspace = join(root, 'workspace')
    const produced = join(root, 'produced')
    populateRenderedInstance(produced)
    cacheFromInstance(workspace, produced, 'rev-111111111111')

    // First publishedHead advance (for example, a source-only relevance.skip commit).
    const first = reconcileCache(workspace, 'rev-222222222222')
    assert.equal(first.warm, false)
    assert.deepEqual(first.knitrCacheKept, ['decks/nsw-precision-nov05'])
    assert.equal(existsSync(join(workspace, SEED_MARKER)), false)
    assert.equal(existsSync(join(workspace, 'output')), false, 'stale output must be cleared')
    assert.equal(existsSync(join(workspace, '_freeze')), false, 'stale _freeze must be cleared')
    assert.equal(existsSync(join(workspace, 'source', '.quarto', 'idx')), false, 'stale .quarto/idx must be cleared')
    assert.equal(
      readFileSync(join(workspace, 'source', 'decks/nsw-precision-nov05_cache/revealjs', `${CHUNK_HASH}.rdb`), 'utf8'),
      'knitr-lazy-load-rdb-v1',
    )

    // A second consecutive publishedHead advance before any full render runs must
    // still keep both `<stem>_cache` and its salvaged `<stem>_files` companion.
    const second = reconcileCache(workspace, 'rev-333333333333')
    assert.equal(second.warm, false)

    const sourceFiles = new Map([
      ['decks/nsw-precision-nov05.qmd', Buffer.from('---\ntitle: Deck\n---\nProse edit only.\n')],
    ])
    const lifecycle = {
      async readRevision(id) {
        return { id, files: [...sourceFiles.keys()].map(path => ({ path, mode: '100644' })) }
      },
      async readRevisionFiles(_id, paths) {
        return new Map(paths.map(path => [path, sourceFiles.get(path)]))
      },
    }
    instance = await materializeBuildInstance({
      name: 'deck-project',
      sourceRevision: 'rev-444444444444',
      buildTree: 'rev-444444444444',
      lifecycle,
      seedProject: workspace,
      seedOutput: true,
      temporaryRoot: root,
    })

    assert.equal(
      readFileSync(join(instance.source, 'decks/nsw-precision-nov05_cache/revealjs', `${CHUNK_HASH}.rdb`), 'utf8'),
      'knitr-lazy-load-rdb-v1',
    )
    assert.equal(
      readFileSync(join(instance.source, 'decks/nsw-precision-nov05_files/figure-revealjs/opener-randomized-plot-2-1.svg'), 'utf8'),
      '<svg>cached-plot</svg>',
    )
    assert.deepEqual(instance.timings.knitrCacheKept, ['decks/nsw-precision-nov05'])
    assert.equal(typeof instance.timings.sourceMs, 'number')
    assert.equal(typeof instance.timings.companionMs, 'number')

    // Once a full build publishes again, cacheFromInstance restores output/ and
    // cleans the temporary salvaged *_files under workspace/source.
    const refreshed = join(root, 'refreshed')
    populateRenderedInstance(refreshed, { cacheBytes: 'knitr-lazy-load-rdb-v2', figureBytes: '<svg>plot-v2</svg>' })
    cacheFromInstance(workspace, refreshed, 'rev-444444444444')
    assert.equal(existsSync(join(workspace, 'source', 'decks/nsw-precision-nov05_files')), false)
    assert.equal(
      readFileSync(join(workspace, 'output', 'decks/nsw-precision-nov05_files/figure-revealjs/opener-randomized-plot-2-1.svg'), 'utf8'),
      '<svg>plot-v2</svg>',
    )
    assert.equal(
      readFileSync(join(workspace, 'source', 'decks/nsw-precision-nov05_cache/revealjs', `${CHUNK_HASH}.rdb`), 'utf8'),
      'knitr-lazy-load-rdb-v2',
    )
  } finally {
    if (instance) rmSync(instance.root, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test('cacheFromInstance removes orphaned *_cache and salvaged *_files when an instance stops producing them', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-executor-cache-orphan-'))
  try {
    const workspace = join(root, 'workspace')
    const first = join(root, 'first')
    populateRenderedInstance(first)
    cacheFromInstance(workspace, first, 'rev-111111111111')
    reconcileCache(workspace, 'rev-222222222222')
    assert.equal(existsSync(join(workspace, 'source', 'decks/nsw-precision-nov05_files')), true)

    const second = join(root, 'second')
    mkdirSync(join(second, 'source'), { recursive: true })
    mkdirSync(join(second, 'output'), { recursive: true })
    cacheFromInstance(workspace, second, 'rev-333333333333')

    assert.equal(existsSync(join(workspace, 'source', 'decks/nsw-precision-nov05_cache')), false)
    assert.equal(existsSync(join(workspace, 'source', 'decks/nsw-precision-nov05_files')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cacheFromInstanceAsync clones cached trees, cleans salvaged companions and invalidates seed marker before replacing bytes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-executor-cache-async-'))
  try {
    const workspace = join(root, 'workspace')
    const first = join(root, 'first')
    populateRenderedInstance(first)
    await cacheFromInstanceAsync(workspace, first, 'rev-111111111111')
    assert.equal(readSeedMarker(workspace)?.revision, 'rev-111111111111')
    assert.equal(
      readFileSync(join(workspace, 'source', 'decks/nsw-precision-nov05_cache/revealjs', `${CHUNK_HASH}.rdb`), 'utf8'),
      'knitr-lazy-load-rdb-v1',
    )

    // Advance publishedHead so salvaged `*_files` exists in workspace/source, then
    // verify `cacheFromInstanceAsync` clears salvaged `*_files` and removes stale caches.
    reconcileCache(workspace, 'rev-222222222222')
    assert.equal(existsSync(join(workspace, 'source', 'decks/nsw-precision-nov05_files')), true)

    const refreshed = join(root, 'refreshed')
    populateRenderedInstance(refreshed, {
      cacheDir: 'decks/other-deck_cache/revealjs',
      cacheBytes: 'knitr-lazy-load-rdb-v2',
      figureDir: 'decks/other-deck_files/figure-revealjs',
      pageFile: 'decks/other-deck.html',
    })
    await cacheFromInstanceAsync(workspace, refreshed, 'rev-222222222222')
    assert.equal(readSeedMarker(workspace)?.revision, 'rev-222222222222')
    assert.equal(existsSync(join(workspace, 'source', 'decks/nsw-precision-nov05_cache')), false)
    assert.equal(existsSync(join(workspace, 'source', 'decks/nsw-precision-nov05_files')), false)
    assert.equal(
      readFileSync(join(workspace, 'source', 'decks/other-deck_cache/revealjs', `${CHUNK_HASH}.rdb`), 'utf8'),
      'knitr-lazy-load-rdb-v2',
    )

    // Mid-clone failure leaves SEED_MARKER absent so the next build never trusts partial bytes.
    await assert.rejects(
      cacheFromInstanceAsync(workspace, refreshed, 'rev-333333333333', {
        cloneImpl: async () => { throw new Error('clone interrupted') },
      }),
      /clone interrupted/,
    )
    assert.equal(existsSync(join(workspace, SEED_MARKER)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('source-only admissions retain an exactly identified paper render', t => {
  const root = mkdtempSync(join(tmpdir(), 'paper-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'output'))
  writeFileSync(join(root, 'output/main.dvi'), 'paper')
  writeFileSync(join(root, SEED_MARKER), JSON.stringify({ version: 1, revision: 'built' }))
  assert.equal(reconcileCache(root, 'notes', 'built').warm, true)
  assert.equal(readFileSync(join(root, 'output/main.dvi'), 'utf8'), 'paper')
  assert.equal(reconcileCache(root, 'notes', 'other-build').warm, false)
  assert.equal(existsSync(join(root, 'output/main.dvi')), false)
})
