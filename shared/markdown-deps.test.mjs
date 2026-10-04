import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { scanMarkdownDependencyClosure, scanMarkdownDeps, RECOGNISED_READ_FUNCTIONS } from './markdown-deps.mjs'

// A NESTED INCLUDE RESOLVES FROM THE TOP-LEVEL DOCUMENT, NOT THE INCLUDING FILE.
//
// This test previously asserted the opposite and it was asserting a bug. Measured with
// quarto 1.9.38 on exactly this shape — `lectures/lecture.qmd` includes
// `../shared-code.qmd` at the project root, which includes `fragments/setup.qmd`, with
// BOTH candidates planted:
//
//   fragments/setup.qmd            SETUP-AT-PROJECT-ROOT   (the including file's dir)
//   lectures/fragments/setup.qmd   SETUP-AT-LECTURES       (the root document's dir)
//
// the render contains SETUP-AT-LECTURES. So the old closure admitted a file the render
// never asks for and omitted the one it does. On Skip's course that cost a failed build:
// `shared/shared-code.qmd` includes `shared/shared-style.qmd`, which Quarto reads from
// `chapters/` and the walk read from `chapters/shared/`.
//
// Both candidates are planted here too, so this fails if anyone restores the rebasing.
test('a nested include resolves against the top-level document, not the including file', () => {
  const source = mkdtempSync(join(tmpdir(), 'tlda-qmd-deps-'))
  mkdirSync(join(source, 'lectures'))
  mkdirSync(join(source, 'fragments'))
  mkdirSync(join(source, 'lectures', 'fragments'))
  writeFileSync(join(source, 'lectures', 'lecture.qmd'), '{{< include ../shared-code.qmd >}}\n')
  writeFileSync(join(source, 'shared-code.qmd'), '{{< include fragments/setup.qmd >}}\n')
  writeFileSync(join(source, 'fragments', 'setup.qmd'), '# At the project root\n')
  writeFileSync(join(source, 'lectures', 'fragments', 'setup.qmd'), '# At the root document\n')

  const closure = scanMarkdownDependencyClosure('lectures/lecture.qmd', source)

  assert.deepEqual(closure.files, [
    'lectures/fragments/setup.qmd',
    'lectures/lecture.qmd',
    'shared-code.qmd',
  ], 'the nested include must resolve from lectures/, the top-level document\'s directory')
  assert.deepEqual(closure.missing, [])
})

// THE WALKER RULE. Skip, 2026-10-02: "all reads have to be literal using a
// function in this list, which is maintained in the repo", "rule is literals
// after all", and why it exists: "it has R, which ahs its own syntax / hence the
// walker rule."
//
// Before this, `withoutInlineCode` masked every backtick run before scanning —
// correct for prose, and the reason a chapter's `read.csv("data/x.csv")` was
// invisible. A chapter's data was reaching the project only because the qmd
// membership path admitted the whole tree by format.
test('a literal read inside an R chunk is a dependency', () => {
  const doc = [
    '---', 'title: t', '---', '',
    '{{< include ../shared/lib.qmd >}}', '',
    '```{r}',
    'd <- read.csv("data/turnout.csv")',
    'source("../shared/helpers.R")',
    '```',
  ].join('\n')
  const refs = scanMarkdownDeps(doc, '/tmp/chapters').map(d => d.ref)
  assert.ok(refs.includes('data/turnout.csv'), `read.csv literal: ${refs.join(',')}`)
  assert.ok(refs.includes('../shared/helpers.R'), `source literal: ${refs.join(',')}`)
  assert.ok(refs.includes('../shared/lib.qmd'), 'the include still comes through')
})

// LITERAL ONLY, which is the rule rather than a shortfall. Following a computed
// path would mean inferring what the code does, and his rule is literals.
test('a computed read path is not followed', () => {
  const doc = ['```{r}', 'x <- read.csv(paste0(prefix, ".csv"))', 'y <- read.csv(file.path(d, "a.csv"))', '```'].join('\n')
  const refs = scanMarkdownDeps(doc, '/tmp').map(d => d.ref)
  assert.deepEqual(refs, [], `nothing computed should be followed, got ${refs.join(',')}`)
})

// The prose pass and the chunk pass must not see each other's text: inline code
// is masked for prose and is not a chunk, so a read named in backticks mid
// sentence is documentation rather than a dependency.
test('a read named in inline code is not a dependency', () => {
  const doc = 'Call `read.csv("inline.csv")` to load it.'
  assert.deepEqual(scanMarkdownDeps(doc, '/tmp').map(d => d.ref), [])
})

// `file.path` is deliberately absent from the list: it constructs a path rather
// than reading one, and Skip said "maybe file.path can go". Measured on the real
// course at 3 uses against read.csv's 238.
test('file.path is not a recognised read', () => {
  assert.ok(!RECOGNISED_READ_FUNCTIONS.includes('file.path'))
  assert.ok(RECOGNISED_READ_FUNCTIONS.includes('read.csv'))
  assert.ok(RECOGNISED_READ_FUNCTIONS.includes('source'))
})
