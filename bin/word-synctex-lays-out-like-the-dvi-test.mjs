#!/usr/bin/env node
// The word-synctex index maps a highlighted word to a box on the page, so it is
// only correct if its compile lays out exactly like the DVI the reader sees.
// Three ways it did not, each from a real paper's build log:
//
//   stale .bbl     -- the word compile found a stale <texBase>.bbl in the
//                     source dir instead of the build's fresh one, and set the
//                     manuscript 2 pages longer than its DVI from the
//                     references on (idiosyncratic-randomization: 56 vs 54).
//   no format      -- when the preamble format could not be built, the target
//                     compiled through the PRETEX wrapper but the word compile
//                     ran the bare .tex: no draft graphics, no .bb rules, and
//                     both passes failed on every PNG figure.
//   xr passes      -- an xr project builds every target twice; the first
//                     pass's word index was built and then overwritten.
//
// A script rather than a `node --test` file, like its runBuild neighbours: the
// build stack holds handles open. RUN IT OUTSIDE THE FENCE:
// `env -u FLEET_ID node bin/word-synctex-lays-out-like-the-dvi-test.mjs`.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

const { initProjectStore, createProject, sourceDir, outputDir } = await import('../server/lib/project-store.mjs')
const { initSyncRooms } = await import('../server/lib/sync-rooms.mjs')
const { runBuild } = await import('../server/lib/build-runner.mjs')

try {
  execFileSync('pdflatex', ['--version'], { stdio: 'ignore' })
} catch {
  console.log('SKIP: no usable pdflatex on PATH (run with env -u FLEET_ID)')
  process.exit(0)
}

// A 40x20 PNG: the figure the PRETEX draft rules size from its .bb sidecar.
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d494844520000002800000014080200000000000000' +
  '0000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')

/** Build one project in its own store; returns its build log lines and output dir. */
async function build(name, files, roots) {
  const root = mkdtempSync(join(tmpdir(), 'word-synctex-'))
  await initProjectStore(root)
  initSyncRooms(root)
  createProject({ name, title: name, mainFile: roots[0], documentRoots: roots.map(path => ({ path, format: 'svg' })) })
  const src = sourceDir(name)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(src, path, '..'), { recursive: true })
    writeFileSync(join(src, path), content)
  }
  const lines = []
  const log = console.log
  console.log = (...args) => { lines.push(args.join(' ')); log(...args) }
  try { await runBuild(name, { sourceRevision: null, acceptSeq: 1 }) } finally { console.log = log }
  return { lines: lines.filter(l => l.startsWith(`[build:${name}]`)), out: outputDir(name) }
}

const pages = path => (gunzipSync(readFileSync(path)).toString('latin1').match(/^\{/gm) || []).length

// ── stale .bbl ──────────────────────────────────────────────────────────────
// The stale .bbl sets eighty references; the fresh one bibtex writes sets one.
// It sits at the source root with the target in a subdirectory, as in that
// paper: the build mirrors the fresh .bbl beside the target, so a stale one
// there would be overwritten before the word compile reads it.
const staleBbl = '\\begin{thebibliography}{99}\n'
  + Array.from({ length: 80 }, (_, i) => `\\bibitem{old${i}} A. Author. A long-gone reference number ${i}, with a title long enough to fill a line. Journal, 1999.\n`).join('')
  + '\\end{thebibliography}\n'
{
  const { lines, out } = await build('stale-bbl', {
    'paper/main.tex': '\\documentclass{article}\n\\begin{document}\nA claim \\cite{fresh}.\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n',
    'paper/refs.bib': '@article{fresh, author={B. Writer}, title={The one reference}, journal={J}, year={2020}}\n',
    'main.bbl': staleBbl,
  }, ['paper/main.tex'])
  assert.ok(lines.some(l => l.includes('Word synctex (fmt)')), lines.join('\n'))
  assert.equal(pages(join(out, 'main-word.synctex.gz')), pages(join(out, 'main.synctex.gz')),
    'the word index must have the pages of the DVI it maps onto')
}

// ── no format ───────────────────────────────────────────────────────────────
// \begin{document} not at the start of a line: no preamble to dump, so the
// target compiles through the PRETEX wrapper.
{
  const { lines, out } = await build('no-format', {
    'main.tex': '\\documentclass{article}\n\\usepackage{graphicx}\n\\relax\\begin{document}\nBefore the figure.\n\n\\includegraphics[width=2in]{figures/plot.png}\n\nAfter it.\n\\end{document}\n',
    'figures/plot.png': PNG,
  }, ['main.tex'])
  assert.ok(lines.some(l => l.includes('No format available')), 'control: this case must build without a format\n' + lines.join('\n'))
  assert.deepEqual(lines.filter(l => /Word synctex .*exited/.test(l)), [], 'the word compile must not fail where the target compile did not')
  assert.equal(pages(join(out, 'main-word.synctex.gz')), pages(join(out, 'main.synctex.gz')))
}

// ── xr passes ───────────────────────────────────────────────────────────────
{
  const { lines } = await build('xr-pair', {
    'paper.tex': '\\documentclass{article}\n\\usepackage{xr}\n\\externaldocument{supplement}\n\\begin{document}\nSee \\ref{supp:a}.\\label{paper:a}\n\\end{document}\n',
    'supplement.tex': '\\documentclass{article}\n\\usepackage{xr}\n\\externaldocument{paper}\n\\begin{document}\n\\section{S}\\label{supp:a}See \\ref{paper:a}.\n\\end{document}\n',
  }, ['paper.tex', 'supplement.tex'])
  assert.ok(lines.some(l => l.includes('running 2 passes')), 'control: this case must be an xr build\n' + lines.join('\n'))
  assert.equal(lines.filter(l => l.includes('Word synctex (fmt)')).length, 2, 'one word index per target, not one per target per pass\n' + lines.join('\n'))
}

console.log('word synctex lays out like the DVI: stale .bbl, no format, xr passes')
process.exit(0)
