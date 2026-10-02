// Per-document admission: one bad member must not refuse the whole revision.
//
// Skip 8877285/8877298: "why is anything refusing a build at all?" / "isn't it
// on the build to error?" Admission selects which documents to build; it never
// validates whether they can build. A member whose dependency closure cannot be
// scanned is admitted anyway — its build errors with an artifact — while the
// readable members route normally.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { chapterDocumentsForRevision } from './build-dispatch.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'

const YML = `project:
  type: book
book:
  chapters:
    - chapters/good.qmd
    - chapters/bad.qmd
`
const GOOD = '# Good\n\nHello.\n'
const BAD = '# Bad\n\n{{< include missing-part.qmd >}}\n'

async function setupBook(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-admission-perdoc-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'book', mainFile: 'index.qmd', format: 'qmd' })
  const lifecycle = await sourceLifecycleStore('book')
  const git = await lifecycle.gitRepository()
  const rev1 = await git.acceptRevision({
    project: 'book',
    files: [
      { path: '_quarto.yml', content: YML },
      { path: 'chapters/good.qmd', content: GOOD },
      { path: 'chapters/bad.qmd', content: BAD },
    ],
    message: 'rev1',
  })
  return { lifecycle, git, rev1 }
}

function captureConsoleError() {
  const lines = []
  const original = console.error
  console.error = (...args) => { lines.push(args.map(String).join(' ')) }
  return { lines, restore() { console.error = original } }
}

test('a revision with one missing include admits every member instead of refusing', async t => {
  const { rev1 } = await setupBook(t)
  const captured = captureConsoleError()
  try {
    const docs = await chapterDocumentsForRevision('book', rev1)
    assert.deepEqual(docs, ['chapters/bad.qmd', 'chapters/good.qmd'])
  } finally {
    captured.restore()
  }
  // Said out loud: the substituted admission names the member and the dependency.
  assert.ok(captured.lines.some(line => line.includes('chapters/bad.qmd') && line.includes('missing-part.qmd')),
    `expected a log line naming the member and the missing include, got: ${JSON.stringify(captured.lines)}`)
})

test('the unscannable member is admitted even when nothing implicates it', async t => {
  const { lifecycle, git, rev1 } = await setupBook(t)
  // A built rev1 narrows rev2's change set to the edited file alone, so routing
  // implicates only the good chapter and the bad one rides the force-admit.
  lifecycle.recordRevisionAdmission('book', rev1, 1)
  lifecycle.recordRevisionPhase('book', rev1, 'build', 'built', { ok: true })
  const rev2 = await git.acceptRevision({
    project: 'book',
    parent: rev1,
    files: [
      { path: '_quarto.yml', content: YML },
      { path: 'chapters/good.qmd', content: `${GOOD}\nMore.\n` },
      { path: 'chapters/bad.qmd', content: BAD },
    ],
    message: 'rev2',
  })
  const captured = captureConsoleError()
  try {
    const docs = await chapterDocumentsForRevision('book', rev2)
    assert.deepEqual(docs, ['chapters/bad.qmd', 'chapters/good.qmd'])
  } finally {
    captured.restore()
  }
})

test('a clean revision routes exactly as before', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-admission-perdoc-clean-'))
  await initProjectStore(root)
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'clean', mainFile: 'index.qmd', format: 'qmd' })
  const lifecycle = await sourceLifecycleStore('clean')
  const git = await lifecycle.gitRepository()
  const rev1 = await git.acceptRevision({
    project: 'clean',
    files: [
      { path: '_quarto.yml', content: YML },
      { path: 'chapters/good.qmd', content: GOOD },
      { path: 'chapters/bad.qmd', content: '# Bad\n\nNo includes here.\n' },
    ],
    message: 'rev1',
  })
  lifecycle.recordRevisionAdmission('clean', rev1, 1)
  lifecycle.recordRevisionPhase('clean', rev1, 'build', 'built', { ok: true })
  const rev2 = await git.acceptRevision({
    project: 'clean',
    parent: rev1,
    files: [
      { path: '_quarto.yml', content: YML },
      { path: 'chapters/good.qmd', content: `${GOOD}\nMore.\n` },
      { path: 'chapters/bad.qmd', content: '# Bad\n\nNo includes here.\n' },
    ],
    message: 'rev2',
  })
  const docs = await chapterDocumentsForRevision('clean', rev2)
  assert.deepEqual(docs, ['chapters/good.qmd'])
})
