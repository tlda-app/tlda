import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceGitStore } from './source-git-store.mjs'
import { changedDeckSlides } from './deck-wrap-findings.mjs'

const DECK = 'decks/deck.qmd'
// Front matter on lines 1-3; slides 2, 3 and 4 start at lines 5, 9 and 13.
const lines = ['---', 'title: T', '---', '', '## One', 'a', 'b', '', '## Two', 'c', 'd', '', '## Three', 'e', 'f']
const slides = [
  { index: 0, sourceLine: null, sourceKind: 'title-metadata' },
  { index: 1, sourceLine: 5 },
  { index: 2, sourceLine: 9 },
  { index: 3, sourceLine: 13 },
]

async function history(edits) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-deck-wrap-'))
  const gitDir = join(dir, 'repo.git')
  execFileSync('git', ['init', '--bare', '--quiet', gitDir])
  const store = createSourceGitStore({ gitDir })
  const base = await store.acceptRevision({ project: 'deck', files: [{ path: DECK, content: lines.join('\n') }, { path: 'style.scss', content: 'a{}' }] })
  const head = await store.acceptRevision({ project: 'deck', parent: base, files: edits })
  return { dir, change: { base, head, diffRevisions: store.diffRevisions, changedLineRanges: store.changedLineRanges } }
}

const edit = (index, text) => lines.map((line, i) => (i === index ? text : line)).join('\n')

test('an edit inside one slide walks only that slide', async () => {
  const { dir, change } = await history([{ path: DECK, content: edit(9, 'c, now longer') }, { path: 'style.scss', content: 'a{}' }])
  try {
    assert.deepEqual(await changedDeckSlides(slides, DECK, change), [3])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a deleted line counts against the slides on both sides of it', async () => {
  const { dir, change } = await history([{ path: DECK, content: lines.filter((_, i) => i !== 7).join('\n') }, { path: 'style.scss', content: 'a{}' }])
  try {
    // Line 8 (blank) of slide 2 is gone; the hunk falls between new lines 7 and 8.
    assert.deepEqual(await changedDeckSlides(slides.map(s => (s.sourceLine > 8 ? { ...s, sourceLine: s.sourceLine - 1 } : s)), DECK, change), [2, 3])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('front matter, another file or no diff walks the whole deck', async () => {
  const front = await history([{ path: DECK, content: edit(1, 'title: U') }, { path: 'style.scss', content: 'a{}' }])
  const style = await history([{ path: DECK, content: edit(9, 'c2') }, { path: 'style.scss', content: 'a{color:red}' }])
  try {
    assert.equal(await changedDeckSlides(slides, DECK, front.change), null)
    assert.equal(await changedDeckSlides(slides, DECK, style.change), null)
    assert.equal(await changedDeckSlides(slides, DECK, { ...front.change, base: front.change.head }), null)
    assert.equal(await changedDeckSlides(slides, DECK, null), null)
  } finally {
    rmSync(front.dir, { recursive: true, force: true })
    rmSync(style.dir, { recursive: true, force: true })
  }
})
