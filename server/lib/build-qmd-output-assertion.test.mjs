import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  assertNativeQmdOutputsComplete,
  linkNativeQmdOutput,
  prunePagesForDeletedSources,
  qmdMissingSeedRoots,
  qmdMissingStandingDeckRoots,
} from './incremental-qmd-build.mjs'

const DECK = 'decks/chapter-sampling-slides.qmd'
const CHAPTER = 'chapters/chapter-sampling.qmd'

function pageFor(source, file = 'x.html') {
  return { file, title: 'X', format: 'qmd', source: { type: 'project-source', format: 'qmd', file: source } }
}

test('a manifest row whose seeded page bytes are absent is re-rendered', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-missing-seed-'))
  try {
    mkdirSync(join(root, '_book', 'decks'), { recursive: true })
    const present = 'decks/present.qmd'
    const absent = 'decks/absent.qmd'
    writeFileSync(join(root, '_book', 'decks', 'present.html'), '<html></html>')
    const manifest = {
      pages: [
        pageFor(present, '_book/decks/present.html'),
        pageFor(absent, '_book/decks/absent.html'),
      ],
    }
    assert.deepEqual(qmdMissingSeedRoots([present, absent], manifest, root), [absent])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a declared deck whose standing reveal file is absent is re-rendered', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-missing-deck-seed-'))
  try {
    mkdirSync(join(root, '_book', 'decks'), { recursive: true })
    writeFileSync(join(root, '_book', 'decks', 'present.html'), '<html><div class="reveal"><div class="slides"><section>ok</section></div></div></html>')
    assert.deepEqual(qmdMissingStandingDeckRoots(root, [
      { deck: 'decks/present.qmd' },
      { deck: 'decks/absent.qmd' },
    ]), ['decks/absent.qmd'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A declared source with no page and no marked failure refuses success, and
// names the source: the linear-deck incident reported 42 pages where 49 were
// expected with errors 0.
test('a declared deck with no page and no marked failure refuses success', () => {
  assert.throws(
    () => assertNativeQmdOutputsComplete({ declaredSources: [CHAPTER, DECK], pages: [pageFor(CHAPTER)] }),
    /refusing success.*decks\/chapter-sampling-slides\.qmd/,
  )
})

test('a page or a marked failure excuses a declared source', () => {
  assert.doesNotThrow(() => assertNativeQmdOutputsComplete({
    declaredSources: [CHAPTER, DECK],
    pages: [pageFor(CHAPTER), pageFor(DECK)],
  }))
  assert.doesNotThrow(() => assertNativeQmdOutputsComplete({
    declaredSources: [CHAPTER, DECK],
    pages: [pageFor(CHAPTER)],
    markedFailed: new Set([DECK]),
  }))
  // Normalization meets across forms: the queue records normalized keys.
  assert.doesNotThrow(() => assertNativeQmdOutputsComplete({
    declaredSources: [DECK],
    pages: [],
    markedFailed: ['./decks/chapter-sampling-slides.qmd'],
  }))
})

// A page whose source is gone with no deletion in the change set is
// unexplained loss, not shrinkage: seed corruption or a tree that lost a
// file outside the diff.
test('a page that lost its source outside the change set refuses success', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-assert-orphan-'))
  try {
    assert.throws(
      () => assertNativeQmdOutputsComplete({
        declaredSources: [],
        pages: [pageFor('chapters/gone.qmd')],
        outDir: root,
        changedFiles: ['index.qmd'],
      }),
      /refusing success.*chapters\/gone\.qmd/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a deletion in the change set excuses an absent source', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-assert-deleted-'))
  try {
    assert.doesNotThrow(() => assertNativeQmdOutputsComplete({
      declaredSources: [],
      pages: [pageFor('chapters/gone.qmd')],
      outDir: root,
      changedFiles: ['chapters/gone.qmd'],
    }))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a null change set skips orphans but still enforces drops', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-assert-null-'))
  try {
    assert.doesNotThrow(() => assertNativeQmdOutputsComplete({
      pages: [pageFor('chapters/gone.qmd')],
      outDir: root,
      changedFiles: null,
    }))
    assert.throws(
      () => assertNativeQmdOutputsComplete({ declaredSources: [DECK], pages: [], changedFiles: null }),
      /refusing success/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('prune drops only undeclared absent sources named in the change set', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-prune-'))
  try {
    mkdirSync(join(root, 'chapters'), { recursive: true })
    writeFileSync(join(root, 'chapters', 'kept.qmd'), '# Kept\n')
    const log = []
    const pages = [
      pageFor('chapters/gone.qmd'), // absent, in changeset, undeclared: prune
      pageFor('chapters/kept.qmd'), // present: keep even though changed
      pageFor('chapters/declared-gone.qmd'), // absent, in changeset, declared: keep
      pageFor('chapters/mystery.qmd'), // absent, not in changeset: keep (assert throws)
    ]
    const { pages: kept, pruned } = prunePagesForDeletedSources(pages, {
      outDir: root,
      declaredSources: ['chapters/declared-gone.qmd'],
      changedFiles: ['chapters/gone.qmd', 'chapters/kept.qmd', 'chapters/declared-gone.qmd'],
      addLog: (line) => log.push(String(line)),
    })
    assert.deepEqual(pruned.map(page => page.source.file), ['chapters/gone.qmd'])
    assert.deepEqual(kept.map(page => page.source.file), ['chapters/kept.qmd', 'chapters/declared-gone.qmd', 'chapters/mystery.qmd'])
    assert.equal(log.length, 1)
    assert.match(log[0], /chapters\/gone\.qmd.*leaves the book/)
    // Input not mutated.
    assert.equal(pages.length, 4)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('prune is a no-op on a null change set', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-prune-null-'))
  try {
    const pages = [pageFor('chapters/gone.qmd')]
    const { pages: kept, pruned } = prunePagesForDeletedSources(pages, { outDir: root, changedFiles: null })
    assert.deepEqual(kept, pages)
    assert.deepEqual(pruned, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A seeded render tree: index declared and rendered, plus a standing render
// for a deleted chapter. Mirrors what the seed join reads.
function linkTree({ declareGone = false, changes = [], deckPairs = [], marked = [], final = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-assert-link-'))
  mkdirSync(join(root, '_book', 'chapters'), { recursive: true })
  const chapters = ['    - index.qmd']
  if (declareGone) chapters.push('    - chapters/gone.qmd')
  writeFileSync(join(root, '_quarto.yml'), `project:\n  type: tlda\nbook:\n  chapters:\n${chapters.join('\n')}\n`)
  writeFileSync(join(root, 'index.qmd'), '# Hi\n')
  writeFileSync(join(root, '_book', 'index.html'), '<html><head><title>Hi</title></head><body>hi</body></html>')
  writeFileSync(join(root, '_book', 'chapters', 'gone.html'), '<html><head><title>Gone</title></head><body>gone</body></html>')
  writeFileSync(join(root, '_book', 'tlda-manifest.json'), JSON.stringify({
    version: 1, kind: 'tlda',
    pages: [
      { file: 'index.html', title: 'Hi', source: { type: 'project-source', format: 'qmd', file: 'index.qmd' } },
      { file: 'chapters/gone.html', title: 'Gone', source: { type: 'project-source', format: 'qmd', file: 'chapters/gone.qmd' } },
    ],
  }))
  const log = []
  const link = () => linkNativeQmdOutput({
    outDir: root, name: 'probe', addLog: (line) => log.push(String(line)), figureStamp: null,
    projectMeta: {}, sourceScopeFiles: null, componentPages: [], deckPairs,
    freshScope: [], priorDocumentManifest: null, changedFiles: changes,
    markedFailed: new Set(marked),
    processedFresh: new Set(), processedDecks: new Set(), loggedMissing: new Set(), final,
  })
  return { root, log, link }
}

test('final link prunes a seeded page whose source the change set deleted', () => {
  const { root, log, link } = linkTree({ changes: ['chapters/gone.qmd'] })
  try {
    const linked = link()
    assert.deepEqual(linked.nativePageInfo.map(page => page.source.file), ['index.qmd'])
    assert.match(log.join('\n'), /chapters\/gone\.qmd.*leaves the book/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('final link refuses a seeded page whose source vanished outside the change set', () => {
  const { root, link } = linkTree({ changes: ['index.qmd'] })
  try {
    assert.throws(() => link(), /refusing success.*chapters\/gone\.qmd/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('final link refuses a declared deck with no render and no mark', () => {
  const { root, link } = linkTree({
    changes: ['index.qmd', 'chapters/gone.qmd'],
    deckPairs: [{ deck: DECK, chapter: CHAPTER }],
  })
  // The change set deletes the stale seeded page, so the only refusal left
  // is the unrendered, unmarked deck.
  try {
    assert.throws(() => link(), /refusing success.*chapter-sampling-slides\.qmd/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('final link passes a missing deck the build already marked failed', () => {
  const { root, link } = linkTree({
    changes: ['index.qmd', 'chapters/gone.qmd'],
    deckPairs: [{ deck: DECK, chapter: CHAPTER }],
    marked: [DECK],
  })
  try {
    const linked = link()
    assert.deepEqual(linked.nativePageInfo.map(page => page.source.file), ['index.qmd'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a per-unit link does not refuse while the queue still drains', () => {
  const { root, link } = linkTree({
    changes: ['index.qmd'],
    deckPairs: [{ deck: DECK, chapter: CHAPTER }],
    final: false,
  })
  try {
    assert.doesNotThrow(() => link())
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A legitimate bulk deletion — a whole part of the book removed in one
// edit — prunes loudly and proceeds. A gate that refused this would be a
// new way to block his edit loop.
test('final link prunes a bulk deletion and proceeds', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-assert-bulk-'))
  try {
    mkdirSync(join(root, '_book', 'chapters'), { recursive: true })
    const removed = ['one', 'two', 'three', 'four', 'five'].map(stem => `chapters/cut-${stem}.qmd`)
    writeFileSync(join(root, '_quarto.yml'), 'project:\n  type: tlda\nbook:\n  chapters:\n    - index.qmd\n')
    writeFileSync(join(root, 'index.qmd'), '# Hi\n')
    writeFileSync(join(root, '_book', 'index.html'), '<html><head><title>Hi</title></head><body>hi</body></html>')
    const seedPages = [
      { file: 'index.html', title: 'Hi', source: { type: 'project-source', format: 'qmd', file: 'index.qmd' } },
    ]
    for (const source of removed) {
      const html = source.replace(/\.qmd$/, '.html')
      writeFileSync(join(root, '_book', html), `<html><head><title>Cut</title></head><body>cut</body></html>`)
      seedPages.push({ file: html, title: 'Cut', source: { type: 'project-source', format: 'qmd', file: source } })
    }
    writeFileSync(join(root, '_book', 'tlda-manifest.json'), JSON.stringify({ version: 1, kind: 'tlda', pages: seedPages }))
    const log = []
    const linked = linkNativeQmdOutput({
      outDir: root, name: 'probe', addLog: (line) => log.push(String(line)), figureStamp: null,
      projectMeta: {}, sourceScopeFiles: null, componentPages: [], deckPairs: [],
      freshScope: [], priorDocumentManifest: null, changedFiles: removed,
      markedFailed: new Set(),
      processedFresh: new Set(), processedDecks: new Set(), loggedMissing: new Set(), final: true,
    })
    assert.deepEqual(linked.nativePageInfo.map(page => page.source.file), ['index.qmd'])
    const pruneLines = log.filter(line => line.includes('leaves the book'))
    assert.equal(pruneLines.length, 5)
    for (const source of removed) {
      assert.ok(pruneLines.some(line => line.includes(source)), `prune names ${source}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
