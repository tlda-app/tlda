import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { publishDeckIntoBook, publishLinearIntoBook, qmdLinearRenderRoots } from './build-qmd.mjs'

const PAIRS = [
  { deck: 'decks/chapter-sampling-slides.qmd', chapter: 'lectures/chapter-sampling.qmd' },
  { deck: 'decks/chapter-bootstrap-slides.qmd', chapter: 'lectures/chapter-bootstrap.qmd' },
]

function linearProject({ profile = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-linear-profile-'))
  if (profile) writeFileSync(join(root, '_quarto-linear.yml'), 'project:\n  type: default\n')
  return root
}

test('BACKOUT 2026-09-29: a full build with the profile renders no linear forms while the gate holds', () => {
  const root = linearProject()
  try {
    // The gate in qmdLinearRenderRoots returns [] unconditionally until
    // sidecar sharing lands and the executor volume has room. Re-land
    // restores the every-declared-deck expectation alongside the code.
    assert.deepEqual(
      qmdLinearRenderRoots(root, { deckPairs: PAIRS, incrementalRoots: null, scopedNativeProject: false }),
      [],
    )
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('an incremental build renders no linear forms, even an empty scope', () => {
  const root = linearProject()
  try {
    // A changed deck: the edit loop renders the deck, not its linear form.
    assert.deepEqual(
      qmdLinearRenderRoots(root, {
        deckPairs: PAIRS,
        incrementalRoots: ['decks/chapter-sampling-slides.qmd'],
        scopedNativeProject: false,
      }),
      [],
    )
    // An artifacts-only scope renders nothing at all, linear included.
    assert.deepEqual(
      qmdLinearRenderRoots(root, { deckPairs: PAIRS, incrementalRoots: [], scopedNativeProject: false }),
      [],
    )
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a scoped project view and a project without the profile render none', () => {
  const root = linearProject()
  const bare = linearProject({ profile: false })
  try {
    assert.deepEqual(
      qmdLinearRenderRoots(root, { deckPairs: PAIRS, incrementalRoots: null, scopedNativeProject: true }),
      [],
    )
    assert.deepEqual(
      qmdLinearRenderRoots(bare, { deckPairs: PAIRS, incrementalRoots: null, scopedNativeProject: false }),
      [],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(bare, { recursive: true, force: true })
  }
})

test('a linear render publishes beside its deck with a renamed sidecar', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-linear-publish-'))
  try {
    const deck = 'decks/chapter-sampling-slides.qmd'
    mkdirSync(join(root, '_linear', 'decks', 'chapter-sampling-slides_files'), { recursive: true })
    mkdirSync(join(root, '_book', 'decks', 'chapter-sampling-slides_files'), { recursive: true })
    writeFileSync(
      join(root, '_linear', 'decks', 'chapter-sampling-slides.html'),
      '<img src="chapter-sampling-slides_files/fig.svg">',
    )
    writeFileSync(join(root, '_linear', 'decks', 'chapter-sampling-slides_files', 'fig.svg'), '<svg></svg>')
    // The deck's own page and sidecar, which the linear publish must not touch.
    writeFileSync(join(root, '_book', 'decks', 'chapter-sampling-slides.html'), '<deck>')
    writeFileSync(join(root, '_book', 'decks', 'chapter-sampling-slides_files', 'deck.svg'), '<svg></svg>')

    assert.equal(publishLinearIntoBook(root, join(root, '_book'), deck), true)
    assert.equal(
      readFileSync(join(root, '_book', 'decks', 'chapter-sampling-slides-linear.html'), 'utf8'),
      '<img src="chapter-sampling-slides-linear_files/fig.svg">',
    )
    assert.equal(
      readFileSync(join(root, '_book', 'decks', 'chapter-sampling-slides-linear_files', 'fig.svg'), 'utf8'),
      '<svg></svg>',
    )
    // Untouched: the deck page, its sidecar, and the _linear staging tree.
    assert.equal(readFileSync(join(root, '_book', 'decks', 'chapter-sampling-slides.html'), 'utf8'), '<deck>')
    assert.equal(
      readFileSync(join(root, '_book', 'decks', 'chapter-sampling-slides_files', 'deck.svg'), 'utf8'),
      '<svg></svg>',
    )
    assert.equal(
      readFileSync(join(root, '_linear', 'decks', 'chapter-sampling-slides.html'), 'utf8'),
      '<img src="chapter-sampling-slides_files/fig.svg">',
    )
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a deck with no linear render publishes nothing and says so', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-linear-publish-miss-'))
  try {
    mkdirSync(join(root, '_book', 'decks'), { recursive: true })
    assert.equal(publishLinearIntoBook(root, join(root, '_book'), 'decks/chapter-sampling-slides.qmd'), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// Regression: a render that succeeded but whose output is missing at publish
// time once returned false silently, and seven decks left the book on a
// success build. The miss now carries the [build] marker.
test('a deck render missing at publish time logs loudly', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-deck-publish-miss-'))
  try {
    mkdirSync(join(root, '_book', 'decks'), { recursive: true })
    const lines = []
    assert.equal(
      publishDeckIntoBook(root, join(root, '_book'), 'decks/chapter-sampling-slides.qmd', (line) => lines.push(line)),
      false,
    )
    assert.match(lines.join('\n'), /\[build\].*missing beside the source/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a linear render missing at publish time logs loudly', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-linear-publish-miss-loud-'))
  try {
    mkdirSync(join(root, '_book', 'decks'), { recursive: true })
    const lines = []
    assert.equal(
      publishLinearIntoBook(root, join(root, '_book'), 'decks/chapter-sampling-slides.qmd', (line) => lines.push(line)),
      false,
    )
    assert.match(lines.join('\n'), /\[build\].*is missing/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
