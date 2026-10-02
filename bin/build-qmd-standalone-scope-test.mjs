#!/usr/bin/env node
// The no-app route's scope contract: the standalone CLI loads, and a change
// to the shared library renders nothing while ordinary changes still do.
//
// The CLI failed at import when the book-machinery strip removed exports it
// still named; the usage run below fails the same way if that recurs.
// The library exclusion is Skip's ruling 2026-10-02: the library is no
// longer part of any document's project, so its edits mark no dependent
// stale. Keyed on the `shared/` location, never on filenames.

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import {
  isSharedLibraryPath,
  qmdDocumentsStaleByDependency,
  qmdIncrementalRenderRoots,
  qmdStandingRenderEntries,
  qmdUnplacedChangedFiles,
} from '../server/lib/incremental-qmd-build.mjs'

const execFileAsync = promisify(execFile)
const repo = join(dirname(fileURLToPath(import.meta.url)), '..')

test('standalone CLI loads: bare run prints usage, not an import error', async () => {
  const run = await execFileAsync(process.execPath, ['bin/build-qmd-standalone.mjs'], { cwd: repo })
    .then(result => ({ code: 0, ...result }))
    .catch(error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }))
  assert.equal(run.code, 2)
  assert.match(run.stderr, /usage: node bin\/build-qmd-standalone\.mjs/)
  assert.doesNotMatch(`${run.stdout}${run.stderr}`, /does not provide an export named/)
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'standalone-scope-'))
  mkdirSync(join(root, 'chapters', 'nested'), { recursive: true })
  mkdirSync(join(root, 'shared'), { recursive: true })
  writeFileSync(join(root, '_quarto.yml'), 'project:\n  type: book\nbook:\n  chapters:\n    - chapters/a.qmd\n    - chapters/b.qmd\n')
  writeFileSync(join(root, 'shared', 'lib.qmd'), '# library\n')
  writeFileSync(join(root, 'chapters', 'a.qmd'), '---\ntitle: A\n---\n\n{{< include ../shared/lib.qmd >}}\n')
  writeFileSync(join(root, 'chapters', 'b.qmd'), '---\ntitle: B\n---\n\nplain chapter\n')
  return root
}

test('library change renders nothing; chapter change renders itself', () => {
  const root = fixture()
  // The control: the library file IS read by a document (placed, not
  // unplaced), so the empty render set below is the exclusion working,
  // not a missing dependency edge.
  assert.deepEqual(qmdUnplacedChangedFiles(root, ['shared/lib.qmd']), [])
  assert.deepEqual(qmdIncrementalRenderRoots(root, ['shared/lib.qmd']), [])
  assert.deepEqual(qmdDocumentsStaleByDependency(root, ['shared/lib.qmd']), [])
  assert.deepEqual(qmdIncrementalRenderRoots(root, ['chapters/a.qmd']), ['chapters/a.qmd'])
  assert.deepEqual(
    qmdIncrementalRenderRoots(root, ['shared/lib.qmd', 'chapters/b.qmd']),
    ['chapters/b.qmd'],
  )
  assert.equal(qmdIncrementalRenderRoots(root, ['_quarto.yml']), null)
  assert.equal(qmdIncrementalRenderRoots(root, []), null)
})

test('standing renders join the manifests without being rendered', () => {
  const root = fixture()
  mkdirSync(join(root, '_book', 'chapters'), { recursive: true })
  writeFileSync(
    join(root, '_book', 'chapters', 'b.html'),
    '<!doctype html><html><head><title>B title</title></head><body><h1>B</h1></body></html>\n',
  )
  const entries = qmdStandingRenderEntries(root, 'chapters/b.qmd')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].file, '_book/chapters/b.html')
  assert.equal(entries[0].title, 'B title')
  assert.equal(entries[0].source.file, 'chapters/b.qmd')
  assert.deepEqual(qmdStandingRenderEntries(root, 'chapters/a.qmd'), [])
})

test('library keying is the shared/ location, not a filename', () => {
  assert.equal(isSharedLibraryPath('shared/lib.qmd'), true)
  assert.equal(isSharedLibraryPath('./shared/lib.qmd'), true)
  assert.equal(isSharedLibraryPath('shared'), true)
  assert.equal(isSharedLibraryPath('chapters/a.qmd'), false)
  assert.equal(isSharedLibraryPath('sharedx/lib.qmd'), false)
  assert.equal(isSharedLibraryPath('chapters/shared-notes.qmd'), false)
})
