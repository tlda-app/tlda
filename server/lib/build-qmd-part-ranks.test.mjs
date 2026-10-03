/**
 * A declared book Part keeps its rank into the live manifests.
 *
 * The rendered page for a Part is only distinguishable from a chapter page by
 * the book declaration: identity, title and page navigation are already on it,
 * and the Part rank exists nowhere else. `_quarto.yml` is where it lives —
 * `part:` names a source file with its member chapters nested beneath it.
 *
 * The declaration the merge must read is the one the accepted revision
 * carries. The live source dir is not it: per-document publishes are
 * sourceless ("output plus caches, no source, no head advance"), so a copy
 * whose pages were all published by that path has an EMPTY `source/`, and a
 * project migrated with one has a stale copy. These tests accept a real
 * revision through the lifecycle store and leave `source/` empty (or hold a
 * conflicting stale declaration) to prove the revision decides.
 *
 * The declaration shape below is the course book's own, read from its
 * `_quarto.yml`: `part:` naming a `.qmd` file, member chapters nested, bare
 * chapter entries after the last part. The pages are a disposable subset.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'

import { mergeQmdChapterManifest } from './build-qmd.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'

const execFileAsync = promisify(execFile)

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

const QUARTO_BOOK_YML = `book:
  chapters:
    - part: part1-one-sample.qmd
      chapters:
        - chapters/chapter-sampling.qmd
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

// In this course `_quarto.yml` is a git symlink onto `_quarto_book.yml`: the
// committed entry is mode 120000 and its blob bytes are the target path.
// acceptRevision writes every entry as 100644, so the symlink entry is made
// with git directly — read the base tree into a temp index, replace that path
// with a 120000 entry carrying the same blob, and commit the tree.
async function commitSymlinkEntry(gitDir, baseCommit, path) {
  const git = args => execFileAsync('git', ['--git-dir', gitDir, ...args])
  const indexFile = join(dirname(gitDir), `index-symlink-${path.replace(/[^\w]+/g, '-')}`)
  const indexed = args => execFileAsync('git', ['--git-dir', gitDir, ...args], {
    env: { ...process.env, GIT_INDEX_FILE: indexFile },
  })
  try {
    await indexed(['read-tree', `${baseCommit}^{tree}`])
    const sha = (await git(['rev-parse', `${baseCommit}:${path}`])).stdout.trim()
    await indexed(['update-index', '--add', '--cacheinfo', `120000,${sha},${path}`])
    const tree = (await indexed(['write-tree'])).stdout.trim()
    const commit = (await git(['commit-tree', tree, '-p', baseCommit, '-m', 'symlink layer'])).stdout.trim()
    return commit
  } finally {
    rmSync(indexFile, { force: true })
  }
}

async function setupBook(t, { declaration = QUARTO_YML, shape = 'symlink', liveDeclaration = null, secondaryDeclaration = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-part-ranks-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'course', mainFile: 'index.qmd', format: 'qmd' })

  // The accepted revision carries the declaration — the authority the merge
  // reads. `source/` stays empty unless the test plants a stale copy in it.
  // A null declaration still accepts a real revision, one that simply
  // carries no `_quarto.yml`.
  const lifecycle = await sourceLifecycleStore('course')
  const git = await lifecycle.gitRepository()
  const gitDir = join(root, 'course', '.source-lifecycle', 'git')
  const files = [{ path: 'index.qmd', content: '# Prediction, Inference, and Causality\n' }]
  if (shape === 'symlink') {
    if (declaration !== null) {
      files.push({ path: '_quarto_book.yml', content: declaration })
      files.push({ path: '_quarto.yml', content: '_quarto_book.yml' })
    }
  } else {
    if (declaration !== null) files.push({ path: '_quarto.yml', content: declaration })
    if (secondaryDeclaration !== null) files.push({ path: '_quarto_book.yml', content: secondaryDeclaration })
  }
  const base = await git.acceptRevision({ project: 'course', files, message: 'book declaration' })
  const revision = shape === 'symlink' && declaration !== null
    ? await commitSymlinkEntry(gitDir, base, '_quarto.yml')
    : base
  if (liveDeclaration !== null) {
    writeFileSync(join(root, 'course', 'source', '_quarto.yml'), liveDeclaration)
  }

  const outputDir = join(root, 'course', 'output')
  // The live pages, plus the document being merged: the merge runs after that
  // completion's bytes applied, so its HTML is standing when it is called.
  for (const entry of [...LIVE_PAGES, PART_TWO]) writePage(outputDir, entry)
  writeFileSync(join(outputDir, 'page-info.json'), JSON.stringify(LIVE_PAGES, null, 2))
  return { outputDir, revision }
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))

const mergeCall = (revision) => ({
  sourceRevision: revision,
  document: 'part2-two-sample.qmd',
  entries: [{ ...PART_TWO, sourceRevision: revision }],
  declaredSources: ['part2-two-sample.qmd'],
})

test('the merge stamps declared Part sources from the accepted revision, with the live source dir empty', async (t) => {
  const { outputDir, revision } = await setupBook(t)
  assert.ok(revision, 'the fixture revision must be real')

  // Exactly the per-document call the adapter files: one part document
  // completes, its own rows stage, and the live manifest merges.
  await mergeQmdChapterManifest('course', mergeCall(revision))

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

test('a real primary book config keeps precedence over the named config', async (t) => {
  const { outputDir, revision } = await setupBook(t, {
    shape: 'primary',
    declaration: QUARTO_YML,
    secondaryDeclaration: QUARTO_BOOK_YML,
  })

  await mergeQmdChapterManifest('course', mergeCall(revision))

  const pages = readJson(join(outputDir, 'page-info.json'))
  const bySource = new Map(pages.map(entry => [entry.source.file, entry]))
  assert.equal(bySource.get('part2-two-sample.qmd').tocLevel, 'part', 'the primary names part two and must win')
  assert.equal(bySource.get('part1-one-sample.qmd').tocLevel, 'part')
})

test('a stale conflicting live declaration does not decide the rank', async (t) => {
  // The live source holds an older copy that names only part one. The
  // revision is the authority: its declaration names both parts, so both are
  // stamped and the stale file's omission does not survive.
  const stale = `book:
  chapters:
    - part: part1-one-sample.qmd
      chapters:
        - chapters/chapter-sampling.qmd
`
  const { outputDir, revision } = await setupBook(t, { liveDeclaration: stale })

  await mergeQmdChapterManifest('course', mergeCall(revision))

  const pages = readJson(join(outputDir, 'page-info.json'))
  const bySource = new Map(pages.map(entry => [entry.source.file, entry]))
  assert.equal(bySource.get('part1-one-sample.qmd').tocLevel, 'part')
  assert.equal(bySource.get('part2-two-sample.qmd').tocLevel, 'part', 'the revision names part two; the stale live copy does not decide')
})

test('a revision carrying no declaration is legitimate no-Part', async (t) => {
  const { outputDir, revision } = await setupBook(t, { declaration: null })

  await mergeQmdChapterManifest('course', mergeCall(revision))

  const pages = readJson(join(outputDir, 'page-info.json'))
  assert.equal(pages.length, LIVE_PAGES.length + 1)
  assert.ok(pages.every(entry => entry.tocLevel === undefined), 'no declaration may tag any page')
  const toc = readJson(join(outputDir, 'toc.json'))
  assert.ok(toc.every(entry => entry.level !== 'part'), 'no declaration may emit a Part row')
})

test('a malformed declaration in the revision fails naming project, revision and file', async (t) => {
  const { outputDir, revision } = await setupBook(t, { shape: 'primary', declaration: 'book:\n  chapters:\n  - part: [unclosed\n' })

  await assert.rejects(
    mergeQmdChapterManifest('course', mergeCall(revision)),
    (error) => {
      assert.match(error.message, /course/)
      assert.match(error.message, new RegExp(String(revision).slice(0, 8)))
      assert.match(error.message, /_quarto\.yml/)
      return true
    },
  )
  // A refused merge writes nothing: the standing pages are untouched.
  const pages = readJson(join(outputDir, 'page-info.json'))
  assert.deepEqual(pages, LIVE_PAGES)
})

test('a revision that does not exist fails naming project, revision and files, and rewrites nothing', async (t) => {
  // `git cat-file --batch` answers "missing" for a path in a valid revision
  // and for every path in a revision that does not exist, so a read of the
  // config alone cannot tell "no config" from "no revision". The readability
  // check has to establish the revision before absence can mean anything.
  const { outputDir } = await setupBook(t)
  const bogus = '0'.repeat(40)

  await assert.rejects(
    mergeQmdChapterManifest('course', mergeCall(bogus)),
    (error) => {
      assert.match(error.message, /course/)
      assert.match(error.message, new RegExp(bogus))
      assert.match(error.message, /_quarto\.yml/)
      return true
    },
  )
  // A refused merge writes nothing: the standing pages are untouched.
  const pages = readJson(join(outputDir, 'page-info.json'))
  assert.deepEqual(pages, LIVE_PAGES)
})
