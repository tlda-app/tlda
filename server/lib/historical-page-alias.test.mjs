/**
 * Two roots can land on one marker file, and the marker must say which it is.
 *
 * `donePath` sanitises a root into a filename with
 * `replace(/[^A-Za-z0-9._-]/g, '_')`, so `chapters/one.qmd` and
 * `chapters_one.qmd` both become `chapters_one.qmd.json`. Whichever rendered
 * last owns the file, and without the root recorded inside it the other
 * document's request is answered with that render -- a different document
 * served as this one's history.
 *
 * WHAT THIS FILE DOES NOT COVER, said plainly because a first version of it
 * pretended otherwise: the alias defect found on 2026-10-17, where
 * `tuesday-deck-storyboard.md` is served at `index.html` and the stem probe
 * answered a stray `index.qmd`, is NOT testable here. `donePath` is keyed by
 * root, so those two never shared a marker file and a unit test of the marker
 * passes with or without that repair. That repair lives in
 * `historicalDocumentForPage` and its proof is a same-version comparison
 * through the served app.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { doneRecordFor, donePath, historicalQuartoDir } from './historical-quarto.mjs'
import { setProjectPathOverride } from './project-store.mjs'

const PROJECT = 'alias-default-column'

// A path override rather than a real store: these tests are about the cache
// marker's rules, and opening the project store would add a database client
// (and its open handles) to a question that does not involve one.
function projectAt() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-alias-store-'))
  setProjectPathOverride(PROJECT, root)
  return root
}

test('a marker is refused for a root whose sanitised filename collides with it', () => {
  const store = projectAt()
  try {
    const hash7 = 'abc1234'
    const dir = historicalQuartoDir(PROJECT, hash7)
    mkdirSync(join(dir, '.done'), { recursive: true })

    // Both roots sanitise to `chapters_one.qmd.json`, so they share one marker.
    const writer = 'chapters/one.qmd'
    const other = 'chapters_one.qmd'
    assert.equal(donePath(PROJECT, hash7, writer), donePath(PROJECT, hash7, other), 'these roots must share a marker file for this test to mean anything')

    writeFileSync(
      donePath(PROJECT, hash7, writer),
      `${JSON.stringify({ root: writer, page: 'chapters/one.html', renderer: 'quarto' })}\n`,
    )

    // The root that wrote it is answered.
    assert.equal(doneRecordFor(PROJECT, hash7, writer, 'quarto')?.page, 'chapters/one.html')
    // The colliding root is not: its render is a different document.
    assert.equal(
      doneRecordFor(PROJECT, hash7, other, 'quarto'),
      null,
      'a marker written for a different root was accepted',
    )
  } finally {
    setProjectPathOverride(PROJECT, null)
    rmSync(store, { recursive: true, force: true })
  }
})

test('a marker written before roots were recorded still answers for its own root', () => {
  const store = projectAt()
  try {
    const hash7 = 'def5678'
    const dir = historicalQuartoDir(PROJECT, hash7)
    mkdirSync(join(dir, '.done'), { recursive: true })
    // Markers predating the root field carry neither `root` nor `renderer`;
    // Quarto wrote every one of them, and they must keep working.
    writeFileSync(donePath(PROJECT, hash7, 'chapters/one.qmd'), `${JSON.stringify({ page: 'chapters/one.html' })}\n`)

    assert.equal(doneRecordFor(PROJECT, hash7, 'chapters/one.qmd', 'quarto')?.page, 'chapters/one.html')
    assert.equal(doneRecordFor(PROJECT, hash7, 'chapters/one.qmd', 'markdown'), null)
  } finally {
    setProjectPathOverride(PROJECT, null)
    rmSync(store, { recursive: true, force: true })
  }
})
