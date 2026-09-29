import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildIncrementalQmd,
  quartoAbsenceDetail,
  qmdIncrementalRenderRoots,
  quartoBookRoots,
  stampFigureUrls,
  writeSourceScopeFile,
} from './incremental-qmd-build.mjs'

// The shared acceptance source both adapters prove against: the bounded
// real-course copy (canonical home + Part 1 + first chapter of Part 2).
const ACCEPTANCE_SOURCE = '/Users/skip/work/qtm285-shared-acceptance'
const hasAcceptanceSource = existsSync(join(ACCEPTANCE_SOURCE, '_quarto.yml'))

const hasQuarto = (() => {
  try { execFileSync('sh', ['-c', 'command -v quarto'], { stdio: 'ignore' }); return true } catch { return false }
})()

// Real renders, minutes long on the 24-document acceptance book. Deliberate
// rather than automatic, following the deck-render control pattern: run with
// TLDA_QUARTO_RENDER_TESTS=1, and this control must pass before any
// build-path change ships.
const RENDER_CONTROL_SKIP = process.env.TLDA_QUARTO_RENDER_TESTS === '1'
  ? (!hasQuarto ? 'quarto not on PATH' : (!hasAcceptanceSource ? `acceptance source missing at ${ACCEPTANCE_SOURCE}` : false))
  : 'set TLDA_QUARTO_RENDER_TESTS=1 to run — real Quarto renders of the acceptance book; this control must pass before any build-path change ships'

// Same gate, smaller book: the ordering regression below needs real quarto
// (stub renders cannot prove which unit the queue ran first) but not the
// 24-document acceptance book — three minimal chapters decide it.
const ORDER_CONTROL_SKIP = process.env.TLDA_QUARTO_RENDER_TESTS === '1'
  ? (!hasQuarto ? 'quarto not on PATH' : false)
  : 'set TLDA_QUARTO_RENDER_TESTS=1 to run — real Quarto renders proving queue order on a cold seed'

function aFigureTree() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-qmd-figures-'))
  mkdirSync(join(root, 'report_files', 'figure-html'), { recursive: true })
  writeFileSync(join(root, 'report_files', 'figure-html', 'plot-1.svg'), '<svg>plot one</svg>')
  writeFileSync(join(root, 'report_files', 'figure-html', 'plot-2.svg'), '<svg>plot two</svg>')
  return root
}

const FIGURE_HTML = `<html><body><p>Some prose.</p>
<img src="report_files/figure-html/plot-1.svg">
<img src="report_files/figure-html/plot-2.svg">
<script src="site_libs/quarto-html/quarto.js"></script>
</body></html>`

test('a prose-only re-render leaves figure URLs unchanged, so the reload 304s', () => {
  const root = aFigureTree()
  try {
    const first = stampFigureUrls(FIGURE_HTML, null, root)
    const second = stampFigureUrls(FIGURE_HTML.replace('Some prose.', 'Edited prose.'), null, root)
    const urls = html => [...html.matchAll(/figure-html\/[^"?]+\?v=([a-f0-9]+)/g)].map(m => m[0])
    assert.deepEqual(urls(first), urls(second))
    assert.equal(new Set(urls(first)).size, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a figure whose bytes change gets a new URL resolving to the new bytes', () => {
  const root = aFigureTree()
  try {
    const before = stampFigureUrls(FIGURE_HTML, null, root)
    writeFileSync(join(root, 'report_files', 'figure-html', 'plot-1.svg'), '<svg>plot one redrawn</svg>')
    const after = stampFigureUrls(FIGURE_HTML, null, root)
    const stampOf = (html, plot) => html.match(new RegExp(`figure-html/${plot}\\.svg\\?v=([a-f0-9]+)`))[1]
    assert.notEqual(stampOf(after, 'plot-1'), stampOf(before, 'plot-1'))
    assert.equal(stampOf(after, 'plot-2'), stampOf(before, 'plot-2'))
    // The stamped URL names the file the bytes live at: strip the query and
    // the new plot is what the browser fetches.
    const url = after.match(/src="([^"]*plot-1\.svg)\?v=[a-f0-9]+"/)[1]
    assert.equal(readFileSync(join(root, url), 'utf8'), '<svg>plot one redrawn</svg>')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stamping moves nothing but the figure ?v= values', () => {
  const root = aFigureTree()
  try {
    const stamped = stampFigureUrls(FIGURE_HTML, null, root)
    assert.equal(stamped.replace(/\?v=[a-f0-9]+/g, ''), FIGURE_HTML)
    assert.match(stamped, /site_libs\/quarto-html\/quarto\.js"/)
    // An explicit stamp still pins every figure URL for byte-identical tests.
    assert.match(stampFigureUrls(FIGURE_HTML, 7, root), /plot-1\.svg\?v=7/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an unreadable figure fails naming the file instead of falling back to the time', () => {
  const root = aFigureTree()
  try {
    assert.throws(
      () => stampFigureUrls('<img src="report_files/figure-html/missing.svg">', null, root),
      /missing\.svg/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('empty destination is the first incremental run: no manifest means whole-project, not a separate path', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-engine-empty-'))
  try {
    // Resolved-empty: the empty tree declares no roots, so nothing reads the
    // file and nothing renders (the caller syncs it as an artifact).
    assert.deepEqual(qmdIncrementalRenderRoots(root, ['chapters/a.qmd']), [])
    assert.equal(qmdIncrementalRenderRoots(root, null), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('engine requires explicit inputs', async () => {
  await assert.rejects(
    buildIncrementalQmd({ sourceDir: null, outputDir: null, mainFiles: ['index.qmd'] }),
    /requires sourceDir and outputDir/,
  )
  await assert.rejects(
    buildIncrementalQmd({ sourceDir: '/tmp', outputDir: '/tmp/out', mainFiles: [] }),
    /requires mainFiles/,
  )
})

test('source scope file is written sorted, or skipped on null', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-engine-scope-'))
  try {
    assert.equal(writeSourceScopeFile(root, null), false)
    assert.equal(existsSync(join(root, 'relevant-files.json')), false)
    assert.equal(writeSourceScopeFile(root, ['b.qmd', 'a.qmd']), true)
    const written = JSON.parse(readFileSync(join(root, 'relevant-files.json'), 'utf8'))
    assert.deepEqual(written.files, ['a.qmd', 'b.qmd'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function hashTree(outDir) {
  const entries = {}
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (entry.isSymbolicLink()) continue
      const rel = relative(outDir, full).replace(/\\/g, '/')
      entries[rel] = createHash('md5').update(readFileSync(full)).digest('hex')
    }
  }
  walk(outDir)
  return entries
}

function readJson(outDir, name) {
  return JSON.parse(readFileSync(join(outDir, name), 'utf8'))
}

test('CLI adapter and engine agree byte-for-byte on a clean acceptance build', { timeout: 3_600_000, skip: RENDER_CONTROL_SKIP }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-engine-agree-'))
  const outCli = join(root, 'cli')
  const outEngine = join(root, 'engine')
  try {
    execFileSync('node', [
      fileURLToPath(new URL('../../bin/build-qmd-standalone.mjs', import.meta.url)),
      '--source', ACCEPTANCE_SOURCE, '--output', outCli,
      '--name', 'agree-cli', '--figure-stamp', '7',
    ], { stdio: 'pipe' })
    await buildIncrementalQmd({
      sourceDir: ACCEPTANCE_SOURCE,
      outputDir: outEngine,
      changedFiles: null,
      mainFiles: quartoBookRoots(ACCEPTANCE_SOURCE),
      name: 'agree-engine',
      log: () => {},
      figureStamp: 7,
      projectMeta: { format: 'qmd', mainFile: 'index.qmd' },
      sourceScopeFiles: null,
      onProjectUpdate: null,
    })
    assert.deepEqual(readJson(outEngine, 'page-info.json'), readJson(outCli, 'page-info.json'))
    assert.deepEqual(readJson(outEngine, 'toc.json'), readJson(outCli, 'toc.json'))
    assert.deepEqual(hashTree(outEngine), hashTree(outCli))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('incremental rebuild changes the edited chapter only; manifest and TOC identical', { timeout: 3_600_000, skip: RENDER_CONTROL_SKIP }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-engine-incr-'))
  const src = join(root, 'src')
  const out = join(root, 'out')
  const EDITED = 'chapters/chapter-sampling.qmd'
  try {
    cpSync(ACCEPTANCE_SOURCE, src, { recursive: true })
    const first = await buildIncrementalQmd({
      sourceDir: src, outputDir: out, changedFiles: null,
      mainFiles: quartoBookRoots(src), name: 'incr-first', log: () => {},
      figureStamp: 7, projectMeta: { format: 'qmd', mainFile: 'index.qmd' },
      sourceScopeFiles: null, onProjectUpdate: null,
    })
    const beforeHtml = {}
    const beforePageInfo = readJson(out, 'page-info.json')
    for (const page of beforePageInfo) {
      beforeHtml[page.file] = readFileSync(join(out, page.file), 'utf8')
    }
    const beforeToc = readJson(out, 'toc.json')

    const editedPath = join(src, EDITED)
    writeFileSync(editedPath, `${readFileSync(editedPath, 'utf8')}\n\nIncremental probe sentence.\n`)
    const second = await buildIncrementalQmd({
      sourceDir: src, outputDir: out, changedFiles: [EDITED],
      mainFiles: quartoBookRoots(src), name: 'incr-second', log: () => {},
      figureStamp: 7, projectMeta: { format: 'qmd', mainFile: 'index.qmd' },
      sourceScopeFiles: null, onProjectUpdate: null,
    })
    assert.deepEqual(second.manifest, first.manifest)
    assert.deepEqual(readJson(out, 'toc.json'), beforeToc)
    const afterPageInfo = readJson(out, 'page-info.json')
    assert.deepEqual(afterPageInfo, beforePageInfo)
    const changedPages = []
    for (const page of afterPageInfo) {
      if (readFileSync(join(out, page.file), 'utf8') !== beforeHtml[page.file]) changedPages.push(page)
    }
    assert.ok(changedPages.length >= 1, 'the edited chapter must re-render')
    for (const page of changedPages) {
      assert.equal(page.source?.file, EDITED, `only the edited chapter may change, but ${page.file} changed`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a missing quarto says which absence it is, so the remedy fits the machine', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-absence-'))
  const installed = join(dir, 'quarto')
  try {
    // Installed but off PATH: the case that cost an agent a full diagnosis on
    // 2026-09-18, where the old message told them to install what they had.
    writeFileSync(installed, '#!/bin/sh\nexit 0\n')
    const present = quartoAbsenceDetail([installed], '/usr/bin:/bin')
    assert.match(present, /installed at/, 'must name where it found quarto')
    assert.match(present, /not on this process's PATH/, 'must say PATH is the problem')
    assert.match(present, /\/usr\/bin:\/bin/, 'must quote the PATH it actually searched')
    assert.doesNotMatch(present, /brew install/, 'must not tell them to install what is already there')

    // Counterfactual: with nothing installed the install advice is the right answer,
    // so this test can fail in both directions rather than only one.
    const absent = quartoAbsenceDetail([join(dir, 'nothing-here')], '/usr/bin:/bin')
    assert.match(absent, /brew install --cask quarto/, 'a genuinely absent quarto still gets install advice')
    assert.doesNotMatch(absent, /installed at/, 'must not claim an install it did not find')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A cold seed correctly widens scope to the whole book — and the changed
// document still renders first. Measured 2026-09-29: a one-file poisson edit
// on a seedless executor rendered 57 documents in plain book order with the
// edit last (~25 minutes in), because the queue ordered by the nulled change
// set instead of the raw one. The scope line pins the widening (so the test
// cannot pass via narrow scope); the unit line pins the order.
test('a cold seed widens scope but the changed document still renders first', { timeout: 3_600_000, skip: ORDER_CONTROL_SKIP }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-engine-order-'))
  const src = join(root, 'src')
  const out = join(root, 'out')
  const EDITED = 'chapters/b-second.qmd'
  try {
    mkdirSync(join(src, 'chapters'), { recursive: true })
    mkdirSync(join(src, '_extensions'), { recursive: true })
    cpSync(
      fileURLToPath(new URL('../../extensions/tlda/_extensions/tlda', import.meta.url)),
      join(src, '_extensions', 'tlda'),
      { recursive: true },
    )
    writeFileSync(join(src, '_quarto.yml'), [
      'project:', '  type: tlda', 'book:', '  title: "Order"',
      '  chapters:', '    - index.qmd', '    - chapters/a-first.qmd', `    - ${EDITED}`, '',
    ].join('\n'))
    writeFileSync(join(src, 'index.qmd'), '# Introduction\n')
    writeFileSync(join(src, 'chapters/a-first.qmd'), '# First\n')
    writeFileSync(join(src, EDITED), '# Second\n')
    const log = []
    await buildIncrementalQmd({
      sourceDir: src, outputDir: out, changedFiles: [EDITED], seededPriorOutput: false,
      mainFiles: quartoBookRoots(src), name: 'order-cold-seed', log: line => log.push(String(line)),
      figureStamp: 7, projectMeta: { format: 'qmd', mainFile: 'index.qmd' },
      sourceScopeFiles: null, onProjectUpdate: null,
    })
    assert.ok(
      log.some(line => line.includes('expanded per-document scope: 3 unit(s)')),
      `cold seed must widen scope; log:\n${log.join('\n')}`,
    )
    const first = log.find(line => /unit 1\/3/.test(line))
    assert.ok(first?.includes(EDITED), `changed document renders first, got: ${first}`)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
