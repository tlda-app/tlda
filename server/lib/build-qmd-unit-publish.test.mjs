import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { publishQmdUnitOutputs } from './build-qmd.mjs'

const CHAPTER = 'chapters/one.qmd'
const CHAPTER_HTML = '_book/chapters/one.html'
const DECK = 'decks/one-slides.qmd'
const DECK_BOOK_HTML = '_book/decks/one-slides.html'
const DECK_BESIDE_HTML = 'decks/one-slides.html'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-unit-publish-'))
  const renderedDir = join(root, 'rendered')
  const outputDir = join(root, 'output')
  mkdirSync(join(renderedDir, '_book', 'chapters'), { recursive: true })
  mkdirSync(join(renderedDir, '_book', 'decks'), { recursive: true })
  mkdirSync(join(renderedDir, 'chapters'), { recursive: true })
  mkdirSync(join(renderedDir, 'decks'), { recursive: true })
  // Declared-output discovery reads the source for output-file frontmatter;
  // plain sources resolve to the default html beside their stem.
  writeFileSync(join(renderedDir, CHAPTER), '# One\n')
  writeFileSync(join(renderedDir, DECK), '# One slides\n')
  return { root, renderedDir, outputDir }
}

test('a chapter unit lands under app/book and static/book with its sidecar', () => {
  const { root, renderedDir, outputDir } = fixture()
  try {
    writeFileSync(join(renderedDir, CHAPTER_HTML), '<html>chapter one, revised</html>')
    mkdirSync(join(renderedDir, '_book', 'chapters', 'one_files'), { recursive: true })
    writeFileSync(join(renderedDir, '_book', 'chapters', 'one_files', 'fig.png'), 'bytes')

    const copied = publishQmdUnitOutputs({ renderedDir, outputDir, root: CHAPTER, kind: 'chapter' })

    assert.equal(copied, 1)
    assert.equal(readFileSync(join(outputDir, 'app', 'book', 'chapters', 'one.html'), 'utf8'), '<html>chapter one, revised</html>')
    assert.equal(readFileSync(join(outputDir, 'static', 'book', 'chapters', 'one.html'), 'utf8'), '<html>chapter one, revised</html>')
    assert.ok(existsSync(join(outputDir, 'app', 'book', 'chapters', 'one_files', 'fig.png')))
    assert.ok(existsSync(join(outputDir, 'static', 'book', 'chapters', 'one_files', 'fig.png')))
    // File bytes only: no manifests, no index.
    assert.ok(!existsSync(join(outputDir, 'page-info.json')))
    assert.ok(!existsSync(join(outputDir, 'static', 'index.html')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a deck unit lands under both book trees plus top-level static decks', () => {
  const { root, renderedDir, outputDir } = fixture()
  try {
    writeFileSync(join(renderedDir, DECK_BOOK_HTML), '<html class="reveal">slides</html>')
    writeFileSync(join(renderedDir, DECK_BESIDE_HTML), '<html class="reveal">slides</html>')

    publishQmdUnitOutputs({ renderedDir, outputDir, root: DECK, kind: 'deck' })

    assert.equal(readFileSync(join(outputDir, 'app', 'book', 'decks', 'one-slides.html'), 'utf8'), '<html class="reveal">slides</html>')
    assert.equal(readFileSync(join(outputDir, 'static', 'book', 'decks', 'one-slides.html'), 'utf8'), '<html class="reveal">slides</html>')
    assert.equal(readFileSync(join(outputDir, 'static', 'decks', 'one-slides.html'), 'utf8'), '<html class="reveal">slides</html>')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('missing outputs copy nothing and say nothing', () => {
  const { root, renderedDir, outputDir } = fixture()
  try {
    const copied = publishQmdUnitOutputs({ renderedDir, outputDir, root: DECK, kind: 'deck' })
    assert.equal(copied, 0)
    assert.ok(!existsSync(join(outputDir, 'app')))
    assert.ok(!existsSync(join(outputDir, 'static')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A unit that failed to render must not replace a previously published good
// version of itself: failing to render a page is not the page ceasing to
// exist. Measured 2026-09-29: a disk-full whole-book rebuild published a
// failure stub over every chapter and gutted the served book while reporting
// success. A failed unit's bytes copy only where nothing stands.
test('a failed unit never overwrites a standing page', () => {
  const { root, renderedDir, outputDir } = fixture()
  try {
    writeFileSync(join(renderedDir, CHAPTER_HTML), '<html>stub: this chapter did not build</html>')
    mkdirSync(join(outputDir, 'app', 'book', 'chapters'), { recursive: true })
    mkdirSync(join(outputDir, 'static', 'book', 'chapters'), { recursive: true })
    writeFileSync(join(outputDir, 'app', 'book', 'chapters', 'one.html'), '<html>the last good chapter</html>')
    writeFileSync(join(outputDir, 'static', 'book', 'chapters', 'one.html'), '<html>the last good chapter</html>')

    publishQmdUnitOutputs({ renderedDir, outputDir, root: CHAPTER, kind: 'chapter', ok: false })

    assert.equal(readFileSync(join(outputDir, 'app', 'book', 'chapters', 'one.html'), 'utf8'), '<html>the last good chapter</html>')
    assert.equal(readFileSync(join(outputDir, 'static', 'book', 'chapters', 'one.html'), 'utf8'), '<html>the last good chapter</html>')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a failed unit still publishes its stub where nothing stands', () => {
  const { root, renderedDir, outputDir } = fixture()
  try {
    writeFileSync(join(renderedDir, CHAPTER_HTML), '<html>stub: this chapter did not build</html>')

    publishQmdUnitOutputs({ renderedDir, outputDir, root: CHAPTER, kind: 'chapter', ok: false })

    assert.equal(readFileSync(join(outputDir, 'app', 'book', 'chapters', 'one.html'), 'utf8'), '<html>stub: this chapter did not build</html>')
    assert.equal(readFileSync(join(outputDir, 'static', 'book', 'chapters', 'one.html'), 'utf8'), '<html>stub: this chapter did not build</html>')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
