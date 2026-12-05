import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { acceptedReadingFiles, readingIndex, readingBlocksFor, collectReadingBlocks, currentReadingIndex, pageReading, stampReadingPage } from './lean-reading.mjs'
import { closeProjectStore, createProject, initProjectStore, projectDir, updateProject } from './project-store.mjs'
import { ensure, historicalCtx } from './ensure.mjs'
import history from '../routes/history.mjs'

const sentence = 'Adding zero preserves the value $x + 0 = x$.'
const paper = [
  '\\documentclass{article}', '\\usepackage{hyperref}', '\\begin{document}',
  '\\subsection{Proof of Lemma~\\ref{lem:example}}',
  '\\begin{equation}\\label{eq:step}', 'x=x', '\\end{equation}',
  sentence, '\\end{document}', '',
].join('\n')
const author = ['import Mathlib', '-- ---- \\ref{eq:step} (adding zero) ----', '-- > ' + sentence,
  'lemma keep (x : Nat) : x + 0 = x := by simp', '-- author note', ''].join('\n')
const file = 'checks/main/reading.lean'
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-paper-reading-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function writeSources(dir) {
  mkdirSync(join(dir, 'checks/main'), { recursive: true })
  writeFileSync(join(dir, file), author)
  writeFileSync(join(dir, 'main.tex'), paper)
}

test('the ordinary source map stamps only the matching target, generation and quote page', async t => {
  const dir = temporary(t)
  writeSources(dir)
  const ctx = { name: 'example', texBase: 'main', mainFile: 'main.tex', outDir: dir, buildDir: dir,
    sourceRevision: 'a'.repeat(40), readingInput: 'b'.repeat(40), readingBlocks: await collectReadingBlocks(dir, 'main.tex', ['main.tex'], async paths => new Set(paths)) }
  const dvi = join(dir, 'main.dvi'), points = join(dir, 'main.synctex.gz')
  writeFileSync(dvi, 'the DVI that generated the page')
  writeFileSync(points, 'the produced SyncTeX')
  const labels = [{ label: 'eq:step', page: 2, yTop: 12, anchor: 'equation.1' }]
  const pages = { 2: [{ file: 'main.tex', line: 8, y: 38 }] }
  const index = currentReadingIndex(ctx, labels, pages, points)
  assert.ok(index, 'target map carries the owned reading')
  assert.deepEqual([index.pages[2][0].paperLine, index.pages[2][0].y, index.pages[2][0].status], [8, 38, 'matched'])
  assert.equal(currentReadingIndex(ctx, labels, pages, dvi), null)
  const mapPath = join(dir, 'main-source-map.json')
  writeFileSync(mapPath, JSON.stringify({ leanReading: index, labels, pages }))
  assert.equal(await pageReading(ctx, 'main', 1), null)
  assert.equal(await pageReading(ctx, 'sibling', 2), null)
  const svg = join(dir, 'main-page-2.svg.tmp')
  const empty = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-72 -72 612 792"><text>paper</text></svg>'
  writeFileSync(svg, empty)
  const first = await pageReading(ctx, 'main', 2)
  stampReadingPage(svg, first)
  assert.match(readFileSync(svg, 'utf8'), /metadata id="tlda-lean-reading"/)
  writeFileSync(svg, empty)
  writeFileSync(mapPath, JSON.stringify({ labels, pages }))
  stampReadingPage(svg, first)
  assert.equal(readFileSync(svg, 'utf8'), empty)
  assert.equal(await pageReading(ctx, 'main', 2), null)
  writeFileSync(mapPath, JSON.stringify({ leanReading: index }))
  writeFileSync(dvi, 'replacement')
  assert.equal(await pageReading(ctx, 'main', 2), null)
})

test('unplaceable quotation stays at its uniquely identified result', async t => {
  const dir = temporary(t)
  writeSources(dir)
  writeFileSync(join(dir, file), author.replace(sentence, 'Entirely unrelated quotation about an orbit.'))
  const blocks = await collectReadingBlocks(dir, 'main.tex', ['main.tex'], async () => new Set([file]))
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].status, 'unplaced')
  assert.equal(blocks[0].passageLine, undefined)
})

test('historical DVI and existing source route use the named input of that version', { skip: spawnSync('pdflatex', ['--version']).status !== 0 }, async t => {
  const dir = temporary(t), name = 'reading-example'
  await initProjectStore(dir)
  t.after(closeProjectStore)
  createProject({ name, mainFile: 'main.tex', title: 'Reader test' })
  await updateProject(name, { targets: [{ mainFile: 'main.tex', texBase: 'main' }] })
  const repo = join(projectDir(name), 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(repo, 'main.tex'), paper)
  git('add', '.'); git('commit', '-qm', 'paper only')
  const old = git('rev-parse', 'HEAD')
  writeSources(repo)
  writeFileSync(join(repo, '.closure'), 'checks/main/excluded.lean\n')
  writeFileSync(join(repo, 'checks/main/excluded.lean'), author)
  writeFileSync(join(repo, 'checks/main/full-input-only.lean'), author)
  git('add', '.'); git('commit', '-qm', 'immutable input')
  const input = git('rev-parse', 'HEAD')
  git('rm', '-q', 'main.tex', 'checks/main/excluded.lean', 'checks/main/full-input-only.lean'); git('commit', '-qm', 'projection\n\nTlda-Build-Tree: ' + input)
  const display = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, 'main.tex'), 'unrelated mutable bytes')
  async function source(version) {
    const handler = history.stack.find(layer => layer.route?.path === '/shadow/source').route.stack.at(-1).handle
    let response, code = 200
    await handler({ params: { name }, query: { version, file } }, {
      status(c) { code = c; return this }, json(data) { response = data },
    })
    return { code, response }
  }
  const selected = await source(display)
  assert.equal(selected.code, 200)
  assert.equal(selected.response.input, input)
  assert.equal(selected.response.content, author)
  assert.equal((await source(old)).code, 404)
  const ctx = historicalCtx(name, display.slice(0, 7), 'main')
  await ensure(ctx, 'main.dvi')
  const reading = (await pageReading(ctx, 'main', 1))?.metadata
  assert.ok(reading, 'ordinary historical DVI generation recorded the companion')
  assert.deepEqual([reading.revision, reading.input, reading.root, reading.target, reading.page], [display, input, 'main.tex', 'main', 1])
  assert.deepEqual(reading.entries.map(item => item.path), [file], 'only the companion present in the accepted projection may link')
  for (const path of ['checks/main/full-input-only.lean', 'checks/main/excluded.lean']) {
    assert.match(git('show', input + ':' + path), /lemma keep/)
    assert.throws(() => git('cat-file', '-e', display + ':' + path))
  }
  const [entry] = reading.entries
  assert.equal(entry.status, 'matched')
  assert.equal(entry.paperLine, 8, 'quote is after the equation, not its heading')
  assert.ok(Number.isFinite(entry.y))
  assert.match(entry.anchor, /equation/)
  if (spawnSync('dvisvgm', ['--version']).status === 0) {
    const svg = readFileSync(await ensure(ctx, 'main-page-1.svg'), 'utf8')
    assert.match(svg, /<metadata id="tlda-lean-reading">/)
    assert.ok(svg.includes(input))
  }
  const absent = historicalCtx(name, old.slice(0, 7), 'main')
  await ensure(absent, 'main.dvi')
  assert.equal(await pageReading(absent, 'main', 1), null)
  if (spawnSync('dvisvgm', ['--version']).status === 0) {
    assert.doesNotMatch(readFileSync(await ensure(absent, 'main-page-1.svg'), 'utf8'), /tlda-lean-reading/)
  }
})

test('ordinary current TeX adapter emits reader metadata only on its owned target', { skip: spawnSync('pdflatex', ['--version']).status !== 0 }, async t => {
  const dir = temporary(t), name = 'current-reading-example'
  const { buildDocument } = await import('./build-document.mjs')
  const { getBuildReporter, setBuildReporter } = await import('./build-runner.mjs')
  const { sourceDir, outputDir } = await import('./project-store.mjs')
  await initProjectStore(dir)
  t.after(closeProjectStore)
  const reporter = getBuildReporter()
  setBuildReporter(new Proxy({ updateProject }, { get: (target, prop) => target[prop] ?? (() => {}) }))
  t.after(() => setBuildReporter(reporter))
  createProject({ name, mainFile: 'main.tex', title: 'Current reader test', format: 'svg',
    documentRoots: [{ path: 'main.tex' }, { path: 'sibling.tex' }] })
  writeSources(sourceDir(name))
  writeFileSync(join(sourceDir(name), 'sibling.tex'), paper.replace('eq:step', 'eq:sibling'))
  const git = (...args) => execFileSync('git', args, { cwd: sourceDir(name), encoding: 'utf8' }).trim()
  git('init', '-qb', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'test@example.invalid')
  git('add', '.'); git('commit', '-qm', 'accepted source')
  const revision = git('rev-parse', 'HEAD'), input = 'c'.repeat(40)
  writeFileSync(join(sourceDir(name), 'checks/main/full-input-only.lean'), author)
  await buildDocument({ name, documentRoots: [{ path: 'main.tex', format: 'svg' }] }, {
    name, sourceRevision: revision, readingInput: input, readAcceptedReadings: paths => acceptedReadingFiles(sourceDir(name), revision, paths),
    reporter: getBuildReporter(),
  })
  const ctx = { name, outDir: outputDir(name), srcDir: sourceDir(name), texBase: 'main' }
  const page = (await pageReading(ctx, 'main', 1))?.metadata
  assert.ok(page, 'published current target map and DVI identify an owned companion')
  assert.deepEqual(page.entries.map(item => item.path), [file])
  assert.deepEqual([page.revision, page.input, page.root, page.entries[0].paperLine], [revision, input, 'main.tex', 8])
  assert.equal(await pageReading(ctx, 'sibling', 1), null)
  if (spawnSync('dvisvgm', ['--version']).status === 0) {
    assert.ok(readFileSync(await ensure(ctx, 'main-page-1.svg'), 'utf8').includes(revision))
    assert.doesNotMatch(readFileSync(await ensure({ ...ctx, texBase: 'sibling' }, 'sibling-page-1.svg'), 'utf8'), /tlda-lean-reading/)
  }
})

// Synthetic equivalents of the two shared-header reports. The private author
// files are checked separately; no manuscript text is part of this fixture.
test('shared headers yield independent quote/proof positions and keep single-proof quotes ordered', () => {
  const paper = ['\\section{One}\\label{sec:one}', 'Alpha is first.', 'Beta is second.',
    '\\section{Two}\\label{sec:two}', 'Term A.', 'Term B.', 'Term C.',
    '\\section{Three}\\label{sec:three}', 'First group.', 'Second group.', 'Repeated.', 'Repeated.',
    '\\section{Elsewhere}', 'Outside.'].join('\n')
  const author = ['-- ---- \\ref{sec:one} (bounds) ----', '-- > Beta is second.', 'lemma a : True := by trivial',
    '-- > Alpha is first.', '@[simp] private theorem b : True := by trivial',
    '-- ---- \\ref{sec:two} (item) ----', '-- > Term A.', 'lemma apart : True := by trivial',
    '-- > Term B.', 'lemma bpart : True := by trivial', '-- > Term C.', 'lemma cpart : True := by trivial',
    '-- ---- \\ref{sec:three} ----', '-- > First group.', '-- retained author note', '-- > Second group.', 'lemma joint : True := by trivial',
    '-- > Second group.', '-- > First group.', 'lemma wrongOrder : True := by trivial',
    '-- > Repeated.', 'lemma ambiguous : True := by trivial', '-- > Outside.', 'lemma missing : True := by trivial'].join('\n')
  const file = 'main.tex', path = 'checks/main/shared.lean'
  const blocks = readingBlocksFor({ sources: [{ file, content: paper }], companions: [{ file: path, content: author }],
    associations: ['sec:one','sec:two','sec:three'].map(label => ({ label, path, file })) })
  assert.deepEqual(blocks.map(b => b.passageLine), [3,2,5,6,7,9,undefined,undefined,undefined])
  assert.deepEqual(blocks.map(b => b.status), [...Array(6).fill('matched'), ...Array(3).fill('unplaced')])
  assert.deepEqual(blocks.slice(0,5).map(b => b.part), ['(bounds)','(bounds)','(item)','(item)','(item)'])
})

test('a uniquely located changed exponent keeps its source coordinate and differs status', () => {
  const source = ['\\section{Bounds}\\label{sec:bound}', 'Take the positive root of $a x^3 + c$.'].join('\n')
  const content = '-- ---- \\ref{sec:bound} ----\n-- > Take the positive root of $a x^2 + c$.\nlemma control : True := by trivial'
  const blocks = readingBlocksFor({ sources: [{ file: 'main.tex', content: source }], companions: [{ file, content }],
    associations: [{ label: 'sec:bound', file: 'main.tex', path: file }] })
  const index = hits => readingIndex({ revision: 'a'.repeat(40), input: 'b'.repeat(40) }, blocks,
    [{ label: 'sec:bound', anchor: 'section.1', page: 41, yTop: 70 }], () => hits, null, { dvi: 'c'.repeat(64) }).pages
  const [placed] = index([{page: 42,y: 287.2}])[42]
  assert.deepEqual([placed.status,placed.passageLine,placed.paperLine,placed.y], ['differs',2,2,287.2])
  for (const hits of [[], [{page: 42, y: 12}, {page: 43, y: 20}]]) {
    const [fallback] = index(hits)[41]
    assert.deepEqual([fallback.status,fallback.passageLine,fallback.paperLine,fallback.y], ['differs',2,1,70])
  }
})

test('a citation whose quotation diverges is a build warning the card shows', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { leanReadingWarnings } = await import('./lean-reading.mjs')
  const { appBuildWarnings } = await import('./build-runner.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'lean-warn-'))
  try {
    const entry = (label, status, startLine) => ({ path: 'checks/main/reading.lean', label, part: '(statement)', startLine, status })
    writeFileSync(join(dir, 'main-source-map.json'), JSON.stringify({ leanReading: { pages: { 1: [entry('lem:a', 'matched', 2), entry('lem:b', 'differs', 6)], 2: [entry('eq:c', 'unplaced', 10)] } } }))
    const warnings = leanReadingWarnings(dir)
    assert.deepEqual(warnings.map(w => w.message), [
      'checks/main/reading.lean:6: WARN: the quotation for \\ref{lem:b} (statement) differs from the paper (page 1)',
      'checks/main/reading.lean:10: WARN: the quotation for \\ref{eq:c} (statement) could not be found in the paper (page 2)',
    ])
    assert.equal(appBuildWarnings(warnings).length, 2, 'in the form the build card keeps')
    assert.deepEqual(leanReadingWarnings(join(dir, 'absent')), [])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
