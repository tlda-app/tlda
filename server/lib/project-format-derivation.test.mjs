import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { closeProjectStore, initProjectStore, createProject, readProject } from './project-store.mjs'

// A project's format used to default to `svg`, and `svg` means "build with
// LaTeX". So "I was not told what this is" resolved to "run pdflatex on it".
//
// That is not hypothetical. Observed end to end through a real server before
// this change: a project whose main file was a .pdf arrived as format:'svg'
// with its own root coerced to svg, went to the LaTeX runner, and died with
// `DVI file not created` — a message about the symptom, never the cause.
//
// A project no longer has a format at all: its roots carry one each.

async function store(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fmt-derive-'))
  await initProjectStore(dir)
  // closeProjectStore is not tidiness: the store client holds the event loop
  // open, so without it the runner never exits and the test looks like a hang
  // rather than a pass.
  t.after(async () => {
    await closeProjectStore()
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

// A project has no format of its own: each declared root carries one, from
// the caller or from its file. The record stores no format or main file.
const rootsOf = async name => (await readProject(name)).documentRoots.map(root => [root.path, root.format])

test('a PDF root is a PDF document, and the record has no format', async t => {
  await store(t)
  createProject({ name: 'a-pdf', documentRoots: ['paper.pdf'] })
  assert.deepEqual(await rootsOf('a-pdf'), [['paper.pdf', 'pdf']])
  const record = await readProject('a-pdf')
  assert.equal(record.format, undefined)
  assert.equal(record.mainFile, undefined)
})

test('a root derives its format from its file', async t => {
  await store(t)
  for (const [file, expected] of [
    ['paper.tex', 'svg'], ['notes.md', 'markdown'], ['talk.qmd', 'qmd'],
    ['page.html', 'html'], ['scan.pdf', 'pdf'],
  ]) {
    const name = `derive-${expected}-${file.replace(/\W/g, '')}`
    createProject({ name, documentRoots: [file] })
    assert.deepEqual(await rootsOf(name), [[file, expected]], `${file} should derive ${expected}`)
  }
})

test('a root\'s explicit format wins over its extension', async t => {
  await store(t)
  // A deck is `.html` on disk and `slides` as a document, and only the caller knows.
  createProject({ name: 'a-deck', documentRoots: [{ path: 'index.html', format: 'slides' }] })
  assert.deepEqual(await rootsOf('a-deck'), [['index.html', 'slides']])
})

test('a project created with no roots declares no documents', async t => {
  await store(t)
  createProject({ name: 'no-main', title: 'No Main' })
  assert.deepEqual(await rootsOf('no-main'), [])
  assert.equal((await readProject('no-main')).format, undefined)
})

test('a file that is no kind of document is refused, not guessed', async t => {
  await store(t)
  assert.throws(() => createProject({ name: 'odd', documentRoots: ['data.csv'] }), /data\.csv.*cannot be inferred/)
})
