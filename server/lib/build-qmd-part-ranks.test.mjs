/**
 * A declared book Part keeps its rank into the live manifests.
 *
 * The rendered page for a Part is only distinguishable from a chapter page by
 * the book declaration: identity, title and page navigation are already on it,
 * and the Part rank exists nowhere else. `_quarto.yml` is where it lives —
 * `part:` names a source file with its member chapters nested beneath it — so
 * the merge that writes the live manifests has to carry it from there.
 *
 * These drive that merge on a disposable book and read the artifacts it
 * serves: `page-info.json` and the panel's `toc.json`. The declaration below
 * is the course book's own shape, read from its `_quarto.yml`: `part:` naming
 * a `.qmd` file, member chapters nested, bare chapter entries after the last
 * part. The pages are a disposable subset.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

import { mergeQmdChapterManifest } from './build-qmd.mjs'
import { closeProjectStore, createProject, initProjectStore } from './project-store.mjs'

const QUARTO_YML = `book:
  title: "Prediction, Inference, and Causality"
  chapters:
    - part: part1-one-sample.qmd
      chapters:
        - chapters/chapter-sampling.qmd
        - homework/homework-calibration.qmd
    - part: part2-two-sample.qmd
      chapters:
        - chapters/chapter-comparing-two-groups.qmd
    - chapters/chapter-programming-reference.qmd
`

function page(sourceFile, title) {
  return {
    file: sourceFile.replace(/\.qmd$/, '.html'),
    width: 1200,
    height: 900,
    title,
    format: 'qmd',
    source: { type: 'project-source', format: 'qmd', file: sourceFile },
  }
}

const PART_ONE = page('part1-one-sample.qmd', 'One-Sample Problems')
const CHAPTER_SAMPLING = page('chapters/chapter-sampling.qmd', 'Sampling')
const HOMEWORK_CALIBRATION = page('homework/homework-calibration.qmd', 'Homework: Calibration')
const PART_TWO = page('part2-two-sample.qmd', 'Two-Sample Problems')
const BARE_CHAPTER = page('chapters/chapter-programming-reference.qmd', 'Programming Reference')

// The live list as a book published before the Part rank existed looked: the
// pages stand with real identity, titles and navigation, and no `tocLevel`.
const LIVE_PAGES = [PART_ONE, CHAPTER_SAMPLING, HOMEWORK_CALIBRATION, BARE_CHAPTER]

function writePage(outDir, entry) {
  const target = join(outDir, entry.file)
  mkdirSync(dirname(target), { recursive: true })
  // The page title as its own h1, so the extractor's dedup leaves exactly one
  // row per page and the assertions read the page row itself.
  writeFileSync(target, `<html><body><h1>${entry.title}</h1></body></html>`)
}

async function setupBook(t, { declaration = QUARTO_YML } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-part-ranks-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'course', mainFile: 'index.qmd', format: 'qmd' })
  const sourceDir = join(root, 'course', 'source')
  const outputDir = join(root, 'course', 'output')
  if (declaration !== null) writeFileSync(join(sourceDir, '_quarto.yml'), declaration)
  // The live pages, plus the document being merged: the merge runs after that
  // completion's bytes applied, so its HTML is standing when it is called.
  for (const entry of [...LIVE_PAGES, PART_TWO]) writePage(outputDir, entry)
  writeFileSync(join(outputDir, 'page-info.json'), JSON.stringify(LIVE_PAGES, null, 2))
  return { outputDir }
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

test('the merge stamps declared Part sources with the Part rank', async (t) => {
  const { outputDir } = await setupBook(t)

  // Exactly the per-document call the adapter files: one part document
  // completes, its own rows stage, and the live manifest merges.
  await mergeQmdChapterManifest('course', {
    sourceRevision: 'rev-part-two',
    document: 'part2-two-sample.qmd',
    entries: [{ ...PART_TWO, sourceRevision: 'rev-part-two' }],
    declaredSources: ['part2-two-sample.qmd'],
  })

  const pages = readJson(join(outputDir, 'page-info.json'))
  const bySource = new Map(pages.map(entry => [entry.source.file, entry]))

  // The Part that just merged, and the Part that was already standing: the
  // declaration names both, so both carry the rank.
  assert.equal(bySource.get('part2-two-sample.qmd').tocLevel, 'part')
  assert.equal(bySource.get('part1-one-sample.qmd').tocLevel, 'part')
  assert.equal(bySource.get('part2-two-sample.qmd').title, 'Two-Sample Problems')
  // Members and bare chapters are not parts.
  assert.equal(bySource.get('chapters/chapter-sampling.qmd').tocLevel, undefined)
  assert.equal(bySource.get('chapters/chapter-programming-reference.qmd').tocLevel, undefined)
  // Title, page identity and navigation are the live rows' own — the stamp is
  // a rank and nothing else.
  assert.equal(bySource.get('chapters/chapter-sampling.qmd').title, 'Sampling')
  assert.equal(bySource.get('chapters/chapter-sampling.qmd').file, 'chapters/chapter-sampling.html')
  assert.equal(bySource.get('chapters/chapter-sampling.qmd').width, 1200)

  // The artifact the panel reads: Part rows at Part rank, members at chapter
  // rank under the reader's existing Chapter N numbering.
  const toc = readJson(join(outputDir, 'toc.json'))
  const row = title => toc.find(entry => entry.title === title || entry.title.endsWith(`: ${title}`))
  assert.equal(row('One-Sample Problems').level, 'part')
  assert.equal(row('Two-Sample Problems').level, 'part')
  assert.equal(row('Sampling').level, 'chapter')
  assert.equal(row('Sampling').title, 'Chapter 1: Sampling')
})

test('without a declared book the merge output is unchanged', async (t) => {
  const { outputDir } = await setupBook(t, { declaration: null })

  await mergeQmdChapterManifest('course', {
    sourceRevision: 'rev-part-two',
    document: 'part2-two-sample.qmd',
    entries: [{ ...PART_TWO, sourceRevision: 'rev-part-two' }],
    declaredSources: ['part2-two-sample.qmd'],
  })

  const pages = readJson(join(outputDir, 'page-info.json'))
  assert.equal(pages.length, LIVE_PAGES.length + 1)
  assert.ok(pages.every(entry => entry.tocLevel === undefined), 'no declaration may tag any page')
  const toc = readJson(join(outputDir, 'toc.json'))
  assert.ok(toc.every(entry => entry.level !== 'part'), 'no declaration may emit a Part row')
})

test('a declaration that cannot be parsed fails the merge by name', async (t) => {
  const { outputDir } = await setupBook(t, { declaration: 'book:\n  chapters:\n  - part: [unclosed\n' })

  await assert.rejects(
    mergeQmdChapterManifest('course', {
      sourceRevision: 'rev-part-two',
      document: 'part2-two-sample.qmd',
      entries: [{ ...PART_TWO, sourceRevision: 'rev-part-two' }],
      declaredSources: ['part2-two-sample.qmd'],
    }),
    (error) => {
      assert.match(error.message, /course/)
      assert.match(error.message, /_quarto\.yml/)
      return true
    },
  )
  // A refused merge writes nothing: the standing pages are untouched.
  const pages = readJson(join(outputDir, 'page-info.json'))
  assert.deepEqual(pages, LIVE_PAGES)
})
