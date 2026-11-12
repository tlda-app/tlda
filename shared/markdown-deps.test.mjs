import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { scanMarkdownDependencyClosure, scanMarkdownDependencyClosureAsync, scanMarkdownDeps, RECOGNISED_READ_FUNCTIONS } from './markdown-deps.mjs'

test('inline delimiters preserve escaping, unequal runs and unmatched spans', () => {
  const cases = [
    ['`[hidden](hidden.md)` [shown](shown.md)', ['shown.md']],
    ['``a `[hidden](hidden.md)` b`` [shown](shown.md)', ['shown.md']],
    ['`unclosed [shown](shown.md)', ['shown.md']],
    ['\\`[shown](shown.md)`', ['shown.md']],
    ['\\\\`[hidden](hidden.md)`', []],
    ['`[hidden](hidden.md)\\` [shown](shown.md)', ['shown.md']],
    ['`unclosed\n[shown](shown.md)`', ['shown.md']],
  ]
  for (const [source, expected] of cases) {
    assert.deepEqual(scanMarkdownDeps(source, '/project').map(dep => dep.ref), expected, source)
  }
})

test('a long conversation line keeps only references outside inline code', () => {
  const source = Array.from({ length: 10000 }, () => '`[example](hidden.md)`').join(' ')
    + ' [actual](actual.md)'
  assert.deepEqual(scanMarkdownDeps(source, '/project').map(dep => dep.ref), ['actual.md'])
})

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

// AN R-CHUNK READ RESOLVES AGAINST THE PROJECT ROOT, NOT THE DOCUMENT.
//
// Quarto executes project code with the project root as the working directory:
// chapters/moments-population.qmd calls read.csv("data/vote-history-markov.csv")
// and the render finds data/ at the root, with no root.dir override anywhere in
// the course. The walk used to resolve that ref against the document's directory,
// so the closure admitted chapters/data/x.csv when planted and otherwise reported
// the read missing while omitting the real file — and a data edit never
// intersected any closure, so every gate sharing this walk (chunk-cache
// invalidation, the root rebuild filter) kept serving pre-edit calculations.
//
// Both candidates are planted here, mirroring the nested-include test above.
function execReadFixture() {
  const source = mkdtempSync(join(tmpdir(), 'tlda-qmd-data-'))
  mkdirSync(join(source, 'chapters'))
  mkdirSync(join(source, 'chapters', 'data'))
  mkdirSync(join(source, 'shared'))
  mkdirSync(join(source, 'data'))
  mkdirSync(join(source, 'R'))
  writeFileSync(join(source, 'chapters', 'doc.qmd'), '{{< include ../shared/lib.qmd >}}\n')
  writeFileSync(join(source, 'shared', 'lib.qmd'), '```{r}\nd <- read.csv("data/x.csv")\nsource("R/helpers.R")\n```\n')
  writeFileSync(join(source, 'data', 'x.csv'), 'v\n1\n')
  writeFileSync(join(source, 'chapters', 'data', 'x.csv'), 'v\n2\n')
  writeFileSync(join(source, 'R', 'helpers.R'), '# helpers\n')
  return source
}

test('an R-chunk data read resolves against the project root', () => {
  const closure = scanMarkdownDependencyClosure('chapters/doc.qmd', execReadFixture(), { includeNavigationLinks: false })

  assert.ok(closure.files.includes('data/x.csv'), `root data must be a member: ${closure.files.join(',')}`)
  assert.ok(!closure.files.includes('chapters/data/x.csv'), 'the document-relative candidate must not be admitted')
  assert.deepEqual(closure.missing, [])
})

test('a sourced R file is a dependency of the reading document', () => {
  const closure = scanMarkdownDependencyClosure('chapters/doc.qmd', execReadFixture(), { includeNavigationLinks: false })

  assert.ok(closure.files.includes('R/helpers.R'), `sourced R must be a member: ${closure.files.join(',')}`)
  assert.deepEqual(closure.missing, [])
})

test('the async closure agrees on execution reads', async () => {
  const closure = await scanMarkdownDependencyClosureAsync('chapters/doc.qmd', execReadFixture())

  assert.ok(closure.files.includes('data/x.csv'), `root data must be a member: ${closure.files.join(',')}`)
  assert.ok(closure.files.includes('R/helpers.R'), `sourced R must be a member: ${closure.files.join(',')}`)
  assert.deepEqual(closure.missing, [])
})

for (const [name, scan] of [['sync', scanMarkdownDependencyClosure], ['async', scanMarkdownDependencyClosureAsync]]) {
  test(`${name}: only genuine source edges execute R assets regardless of earlier asset references`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-r-source-edges-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, 'R'))
    writeFileSync(join(root, 'R/notes.R'), 'source("R/child.R")')
    writeFileSync(join(root, 'R/child.R'), '# reached only by executing notes.R')
    const link = '[Download R](R/notes.R)'
    const source = 'source("R/notes.R")'
    const read = 'readLines("R/notes.R")'
    const chunk = code => `\`\`\`{r}\n${code}\n\`\`\``
    for (const scenario of [
      { label: 'download only', markdown: link },
      { label: 'Markdown data reader only', markdown: chunk(read) },
      { label: 'raw R data reader only', r: read },
      { label: 'download before source', markdown: `${link}\n${chunk(source)}`, executes: true },
      { label: 'source before download', markdown: `${chunk(source)}\n${link}`, executes: true },
      { label: 'Markdown read before source', markdown: chunk(`${read}\n${source}`), executes: true },
      { label: 'Markdown source before read', markdown: chunk(`${source}\n${read}`), executes: true },
      { label: 'raw R read before source', r: `${read}\n${source}`, executes: true },
      { label: 'raw R source before read', r: `${source}\n${read}`, executes: true },
    ]) {
      writeFileSync(join(root, 'main.qmd'), `${chunk('source("R/entry.R")')}\n${scenario.markdown || ''}`)
      writeFileSync(join(root, 'R/entry.R'), scenario.r || '# no other reads')
      const closure = await scan('main.qmd', root)
      assert.ok(closure.assets.includes('R/notes.R'), `${scenario.label}: ordinary asset admission is preserved`)
      assert.equal(closure.assets.includes('R/child.R'), !!scenario.executes, scenario.label)
      assert.deepEqual(closure.markdown, ['main.qmd'])
      assert.deepEqual(closure.missing, [])
    }
  })

  test(`${name}: reached R assets carry literal reads transitively without becoming Markdown`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-r-deps-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const dir of ['chapters', 'shared', 'R', 'data']) mkdirSync(join(root, dir))
    writeFileSync(join(root, 'chapters/doc.qmd'), [
      '{{< include ../shared/lib.qmd >}}',
      'Prose source("prose.R") and `source("inline.R")` are not execution reads.',
    ].join('\n'))
    writeFileSync(join(root, 'shared/lib.qmd'), '```{r}\nsource("R/entry.R")\nsource("R/entry.R")\n```')
    writeFileSync(join(root, 'R/entry.R'), [
      'source("R/nested.r")',
      'source(file.path("R", "computed.R"))',
      'read.csv(f)',
      'example <- "![](not-an-image.png) {{< include not-markdown.qmd >}}"',
      ...RECOGNISED_READ_FUNCTIONS.map((fn, i) => `${fn}("data/${i}.txt")`),
    ].join('\n'))
    writeFileSync(join(root, 'R/nested.r'), 'source("R/entry.R")\nsource("R/missing.R")\nsource("../outside.R")')
    for (let i = 0; i < RECOGNISED_READ_FUNCTIONS.length; i++) writeFileSync(join(root, `data/${i}.txt`), 'value')

    const closure = await scan('chapters/doc.qmd', root)
    assert.deepEqual(closure.markdown, ['chapters/doc.qmd', 'shared/lib.qmd'])
    assert.deepEqual(closure.assets, ['R/entry.R', 'R/nested.r', ...RECOGNISED_READ_FUNCTIONS.map((_, i) => `data/${i}.txt`)].sort())
    assert.deepEqual(closure.missing, [{ from: 'R/nested.r', ref: 'R/missing.R', path: 'R/missing.R' }])
    assert.equal(new Set(closure.files).size, closure.files.length, 'repeated and cyclic sources are visited once')
  })

  test(`${name}: R traversal keeps root, exclude and symlink-target boundaries`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'tlda-r-boundaries-'))
    const outside = mkdtempSync(join(tmpdir(), 'tlda-r-outside-'))
    t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) })
    for (const dir of ['R', 'R/excluded', 'data']) mkdirSync(join(root, dir))
    writeFileSync(join(root, 'main.qmd'), '```{r}\nsource("R/entry.R")\n```')
    writeFileSync(join(root, 'R/entry.R'), [
      'source("R/alias.R")', 'source("R/excluded/skip.R")',
      'source("R/excluded-alias.R")', 'source("R/outside.R")',
    ].join('\n'))
    writeFileSync(join(root, 'R/real.R'), 'read.csv("data/kept.csv")')
    writeFileSync(join(root, 'R/excluded/skip.R'), 'source("R/must-not-report.R")')
    writeFileSync(join(outside, 'outside.R'), 'source("R/must-not-read.R")')
    writeFileSync(join(root, 'data/kept.csv'), 'value')
    symlinkSync('real.R', join(root, 'R/alias.R'))
    symlinkSync('excluded/skip.R', join(root, 'R/excluded-alias.R'))
    symlinkSync(join(outside, 'outside.R'), join(root, 'R/outside.R'))

    const closure = await scan('main.qmd', root, { exclude: ['R/excluded'] })
    assert.deepEqual(closure.markdown, ['main.qmd'])
    assert.ok(closure.assets.includes('R/alias.R'))
    assert.ok(closure.assets.includes('R/real.R'), 'the contained symlink target travels with the asset')
    assert.ok(closure.assets.includes('data/kept.csv'))
    assert.ok(!closure.files.includes('R/excluded/skip.R'))
    assert.deepEqual(closure.missing, [], 'excluded/outside target bodies must not be scanned')
  })
}
