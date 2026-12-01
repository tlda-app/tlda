#!/usr/bin/env node
// A figure with an SVG beside its PDF must print in the served PDF.
//
// The DVI build wrote a MediaBox-only stub over every PDF that had an SVG
// beside it, in the build's source tree. Publication swaps that tree into the
// project's source, and the served PDF is compiled from there, so the figure
// printed as an empty box with its caption -- ten of them in one paper.
//
// The stub overwrite was added because a real PDF with a broken MediaBox was
// thought to mis-size the figure in the DVI. The DVI sizes a PDF figure from
// its .bb (PRETEX's \DeclareGraphicsRule{.pdf}{eps}{.bb}), which the SVG still
// writes, so that case is kept here as its own control.
//
// A script like its runBuild neighbours. RUN IT OUTSIDE THE FENCE:
// `env -u FLEET_ID node bin/a-real-figure-pdf-survives-the-build-test.mjs`.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { initProjectStore, createProject, sourceDir } = await import('../server/lib/project-store.mjs')
const { initSyncRooms } = await import('../server/lib/sync-rooms.mjs')
const { runBuild } = await import('../server/lib/build-runner.mjs')
const { buildPdfExport, currentCtx } = await import('../server/lib/ensure.mjs')

for (const [tool, flag] of [['pdflatex', '--version'], ['latexmk', '-v'], ['pdftotext', '-v']]) {
  try { execFileSync(tool, [flag], { stdio: 'ignore' }) } catch {
    console.log(`SKIP: no usable ${tool} on PATH (run with env -u FLEET_ID)`)
    process.exit(0)
  }
}

const MARK = 'RealFigureInk'
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="288" height="144" viewBox="0 0 288 144"><rect width="288" height="144" fill="#ccc"/></svg>\n'
const MAIN = '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nBefore.\n\n'
  + '\\begin{figure}\\centering\\includegraphics[width=3in]{figures/plot}\\caption{The plot.}\\end{figure}\n\nAfter.\n\\end{document}\n'

/** A real figure PDF with text on it, made the way a paper's figures are. */
function realFigurePdf() {
  const dir = mkdtempSync(join(tmpdir(), 'real-figure-'))
  writeFileSync(join(dir, 'plot.tex'), `\\documentclass{standalone}\n\\begin{document}\n${MARK}\n\\end{document}\n`)
  execFileSync('pdflatex', ['-interaction=nonstopmode', 'plot.tex'], { cwd: dir, stdio: 'ignore' })
  return readFileSync(join(dir, 'plot.pdf'))
}

async function build(name, pdf) {
  const root = mkdtempSync(join(tmpdir(), 'figure-pdf-'))
  await initProjectStore(root)
  initSyncRooms(root)
  createProject({ name, title: name, mainFile: 'main.tex' })
  const src = sourceDir(name)
  mkdirSync(join(src, 'figures'), { recursive: true })
  writeFileSync(join(src, 'main.tex'), MAIN)
  writeFileSync(join(src, 'figures', 'plot.svg'), SVG)
  writeFileSync(join(src, 'figures', 'plot.pdf'), pdf)
  const lines = []
  const log = console.log
  console.log = (...args) => { lines.push(args.join(' ')); log(...args) }
  try { await runBuild(name, { sourceRevision: null, acceptSeq: 1 }) } finally { console.log = log }
  return { src, lines: lines.filter(l => l.startsWith(`[build:${name}]`)) }
}

// ── a real figure PDF ───────────────────────────────────────────────────────
{
  const pdf = realFigurePdf()
  const { src } = await build('real-figure', pdf)
  assert.ok(readFileSync(join(src, 'figures', 'plot.pdf')).equals(pdf),
    'the build must leave the figure PDF in the source as it found it')
  const ctx = currentCtx('real-figure', 'main')
  await buildPdfExport(ctx, 'main.pdf')
  const text = execFileSync('pdftotext', [join(ctx.outDir, 'main.pdf'), '-']).toString()
  assert.ok(text.includes('The plot.'), `control: the served PDF has the caption\n${text}`)
  assert.ok(text.includes(MARK), `the served PDF must carry the figure itself, not an empty box\n${text}`)
}

// ── a broken figure PDF ─────────────────────────────────────────────────────
// No MediaBox and no xref: the DVI build still sizes the figure from the SVG.
{
  const broken = Buffer.from('%PDF-1.4\n% truncated cairo output\n')
  const { src, lines } = await build('broken-figure', broken)
  assert.ok(readFileSync(join(src, 'figures', 'plot.pdf')).equals(broken), 'a real PDF is never replaced, even a broken one')
  assert.equal(readFileSync(join(src, 'figures', 'plot.bb'), 'utf8').split('\n')[0], '%%BoundingBox: 0 0 288 144',
    'the DVI sizes the figure from the SVG')
  assert.ok(lines.some(l => /Build status signal sent \(0 errors/.test(l)), `the DVI build must not fail on it\n${lines.join('\n')}`)
}

// ── an SVG with no PDF ──────────────────────────────────────────────────────
{
  const root = mkdtempSync(join(tmpdir(), 'figure-pdf-'))
  await initProjectStore(root)
  initSyncRooms(root)
  createProject({ name: 'svg-only', title: 'svg-only', mainFile: 'main.tex' })
  const src = sourceDir('svg-only')
  mkdirSync(join(src, 'figures'), { recursive: true })
  writeFileSync(join(src, 'main.tex'), MAIN)
  writeFileSync(join(src, 'figures', 'plot.svg'), SVG)
  await runBuild('svg-only', { sourceRevision: null, acceptSeq: 1 })
  assert.match(readFileSync(join(src, 'figures', 'plot.pdf'), 'latin1'), /MediaBox\[0 0 288 144\]/,
    'control: an SVG-only figure still gets the stub it needs to be found')
}

console.log('a real figure PDF survives the build and prints in the served PDF')
process.exit(0)
