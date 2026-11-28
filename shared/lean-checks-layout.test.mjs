// Lean companions belong to the project, not to a TeX file name. Any Lean file
// under checks/ is a companion; each target attaches the blocks whose label it
// defines exactly once, so splitting a paper, renaming its root or moving a
// lemma between body and supplement detaches nothing. Imports resolve in the
// file's Lake package, and the package's config, toolchain and the checks/
// READMEs travel with attached companions.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { scanTexDependencyClosure } from './tex-deps.mjs'

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-checks-layout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (file, content) => {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  const attached = (root, documentRoots = [root]) => {
    let labels = []
    scanTexDependencyClosure(root, dir, { documentRoots, onCompanions: found => { labels = found.associations.map(item => `${item.path}#${item.label}`) } })
    return labels.sort()
  }
  return { dir, put, attached }
}

const reading = String.raw`-- ---- \ref{thm:body} (statement) ----
-- > Every bounded sequence has a convergent subsequence.
theorem body_result : True := trivial
-- ---- \ref{lem:supp} (statement) ----
-- > The tail of the sequence is eventually small.
theorem supplement_result : True := trivial
`

test('splitting a paper into a letter and a standalone xr supplement detaches nothing', t => {
  const { put, dir, attached } = project(t)
  put('main.tex', String.raw`\documentclass{article}\begin{document}
\begin{theorem}\label{thm:body}Every bounded sequence has a convergent subsequence.\end{theorem}
\appendix\input{appendix}
\end{document}`)
  put('appendix.tex', String.raw`\begin{lemma}\label{lem:supp}The tail of the sequence is eventually small.\end{lemma}`)
  put('checks/main/Reading.lean', reading)
  assert.deepEqual(attached('main.tex'), ['checks/main/Reading.lean#lem:supp', 'checks/main/Reading.lean#thm:body'])

  // The split: main.tex goes; the letter keeps the body, and the supplement is
  // its own root reading the letter's labels through xr. Reading.lean stays put.
  rmSync(join(dir, 'main.tex'))
  put('letter.tex', String.raw`\documentclass{article}\usepackage{xr}\externaldocument{supplement}\begin{document}
\begin{theorem}\label{thm:body}Every bounded sequence has a convergent subsequence.\end{theorem}
\end{document}`)
  put('supplement.tex', String.raw`\documentclass{article}\usepackage{xr}\externaldocument{letter}\begin{document}
\input{appendix}
\end{document}`)
  const roots = ['letter.tex', 'supplement.tex']
  assert.deepEqual(attached('letter.tex', roots), ['checks/main/Reading.lean#thm:body'])
  assert.deepEqual(attached('supplement.tex', roots), ['checks/main/Reading.lean#lem:supp'])

  // Renaming the letter's root changes no association.
  renameSync(join(dir, 'letter.tex'), join(dir, 'paper.tex'))
  put('supplement.tex', String.raw`\documentclass{article}\usepackage{xr}\externaldocument{paper}\begin{document}
\input{appendix}
\end{document}`)
  assert.deepEqual(attached('paper.tex', ['paper.tex', 'supplement.tex']), ['checks/main/Reading.lean#thm:body'])

  // Moving the lemma from the supplement into the body moves its reading with it.
  put('appendix.tex', '')
  put('paper.tex', String.raw`\documentclass{article}\usepackage{xr}\externaldocument{supplement}\begin{document}
\begin{theorem}\label{thm:body}Every bounded sequence has a convergent subsequence.\end{theorem}
\begin{lemma}\label{lem:supp}The tail of the sequence is eventually small.\end{lemma}
\end{document}`)
  assert.deepEqual(attached('paper.tex', ['paper.tex', 'supplement.tex']), ['checks/main/Reading.lean#lem:supp', 'checks/main/Reading.lean#thm:body'])
  assert.deepEqual(attached('supplement.tex', ['paper.tex', 'supplement.tex']), [])
})

test('a companion directly under checks/ and in any subfolder attaches', t => {
  const { put, attached } = project(t)
  put('letter.tex', String.raw`\label{thm:body}`)
  put('checks/Reading.lean', String.raw`-- ---- \ref{thm:body} ----`)
  put('checks/Deterministic/Deep/Reading.lean', String.raw`-- ---- \ref{thm:body} ----`)
  assert.deepEqual(attached('letter.tex'), ['checks/Deterministic/Deep/Reading.lean#thm:body', 'checks/Reading.lean#thm:body'])
})

test('a bare label two unrelated roots define is refused; target/label attaches to that target only', t => {
  const { put, dir } = project(t)
  put('paperA.tex', String.raw`\begin{theorem}\label{thm:main}A.\end{theorem}`)
  put('paperB.tex', String.raw`\begin{theorem}\label{thm:main}B.\end{theorem}`)
  put('checks/Bare.lean', String.raw`-- ---- \ref{thm:main} ----`)
  put('checks/Chosen.lean', String.raw`-- ---- \ref{paperA/thm:main} ----`)
  const roots = ['paperA.tex', 'paperB.tex']
  const found = {}
  for (const root of roots) {
    const closure = scanTexDependencyClosure(root, dir, { documentRoots: roots, onCompanions: readings => { found[root] = readings } })
    assert.equal(closure.files.includes('checks/Bare.lean'), false, `${root}: the bare label is ambiguous`)
    assert.equal(closure.files.includes('checks/Chosen.lean'), root === 'paperA.tex')
  }
  assert.deepEqual(found['paperA.tex'].associations, [{ file: 'paperA.tex', label: 'thm:main', written: 'paperA/thm:main', path: 'checks/Chosen.lean' }])
  assert.deepEqual(found['paperB.tex'].associations, [])
  for (const root of roots) assert.deepEqual(found[root].refusals, [{ path: 'checks/Bare.lean', line: 1, label: 'thm:main', targets: ['paperA', 'paperB'] }])
})

test('imports resolve in the Lake package source directories; config, toolchain and READMEs travel with them', t => {
  const { put, dir } = project(t)
  put('paper.tex', String.raw`\label{thm:body}`)
  put('lakefile.toml', 'name = "paper"\n\n[[lean_lib]]\nname = "Proofs"\nsrcDir = "Lean"\n')
  put('lean-toolchain', 'leanprover/lean4:v4.36.0\n')
  put('checks/README.md', '# How the readings are checked\n')
  put('checks/sub/README', 'notes\n')
  put('checks/Reading.lean', String.raw`import Proofs.Main
-- ---- \ref{thm:body} ----`)
  put('Lean/Proofs/Main.lean', 'import Proofs.Helper\n')
  put('Lean/Proofs/Helper.lean', 'def helper := 1\n')
  put('Lean/Proofs/Unused.lean', 'def unused := 2\n')
  put('.lake/packages/proofs/Proofs/Main.lean', 'def installed := 3\n')
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).files, [
    'Lean/Proofs/Helper.lean', 'Lean/Proofs/Main.lean', 'checks/README.md', 'checks/Reading.lean', 'checks/sub/README',
    'lakefile.toml', 'lean-toolchain', 'paper.tex',
  ])
})

test('a nested Lake package resolves imports in its own srcDir, lakefile.lean too', t => {
  const { put, dir } = project(t)
  put('paper.tex', String.raw`\label{thm:body}`)
  put('checks/pkg/lakefile.lean', 'import Lake\nopen Lake DSL\npackage pkg where\n  srcDir := "src"\n')
  put('checks/pkg/lean-toolchain', 'leanprover/lean4:v4.36.0\n')
  put('checks/pkg/Reading.lean', String.raw`import Pkg.Facts
-- ---- \ref{thm:body} ----`)
  put('checks/pkg/src/Pkg/Facts.lean', 'def fact := 1\n')
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).files, [
    'checks/pkg/Reading.lean', 'checks/pkg/lakefile.lean', 'checks/pkg/lean-toolchain', 'checks/pkg/src/Pkg/Facts.lean', 'paper.tex',
  ])
})

test('with no attached companion, no Lake or README file enters the closure', t => {
  const { put, dir } = project(t)
  put('paper.tex', String.raw`\label{thm:body}`)
  put('lakefile.toml', 'name = "paper"\n')
  put('checks/README.md', '# notes\n')
  put('checks/Reading.lean', String.raw`-- ---- \ref{thm:elsewhere} ----`)
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).files, ['paper.tex'])
})

test('srcDir alone: a companion the stem rule also admits finds its imports under the Lake srcDir', t => {
  const { put, dir } = project(t)
  put('main.tex', String.raw`\label{thm:body}`)
  put('lakefile.toml', 'name = "paper"\nsrcDir = "Lean"\n')
  put('checks/main/Reading.lean', String.raw`import Proofs.Main
-- ---- \ref{thm:body} ----`)
  put('Lean/Proofs/Main.lean', 'def proof := 1\n')
  assert.ok(scanTexDependencyClosure('main.tex', dir).files.includes('Lean/Proofs/Main.lean'), 'the imported proof module is in the closure')
})

test('nothing under a .lake directory in checks/ is read as a companion', t => {
  const { put, dir } = project(t)
  put('paper.tex', String.raw`\label{thm:body}`)
  put('checks/Reading.lean', String.raw`-- ---- \ref{thm:body} ----`)
  put('checks/.lake/packages/dep/Dep.lean', String.raw`-- ---- \ref{thm:body} ----`)
  put('checks/pkg/.lake/build/Gen.lean', String.raw`-- ---- \ref{thm:body} ----`)
  let companions = []
  const closure = scanTexDependencyClosure('paper.tex', dir, { onCompanions: found => { companions = found.companions.map(c => c.file) } })
  assert.deepEqual(closure.files, ['checks/Reading.lean', 'paper.tex'])
  assert.deepEqual(companions, ['checks/Reading.lean'], 'the walk does not read .lake')
})

test('a label written with a slash stays that label unless the named target defines the rest', t => {
  const { put, attached } = project(t)
  put('fig.tex', String.raw`\label{fig/plot}`)
  put('paper.tex', String.raw`\label{fig/table} \label{thm:body}`)
  put('checks/Figures.lean', String.raw`-- ---- \ref{fig/plot} ----
-- ---- \ref{fig/table} ----`)
  const roots = ['fig.tex', 'paper.tex']
  assert.deepEqual(attached('fig.tex', roots), ['checks/Figures.lean#fig/plot'])
  assert.deepEqual(attached('paper.tex', roots), ['checks/Figures.lean#fig/table'])
  // When the named target does define the rest, the prefix qualifies.
  put('fig.tex', String.raw`\label{fig/plot} \label{table}`)
  put('paper.tex', String.raw`\label{table}`)
  assert.deepEqual(attached('fig.tex', roots), ['checks/Figures.lean#fig/plot', 'checks/Figures.lean#table'])
  assert.deepEqual(attached('paper.tex', roots), [])
})

test('a TOML literal-string srcDir is read', t => {
  const { put, dir } = project(t)
  put('paper.tex', String.raw`\label{thm:body}`)
  put('lakefile.toml', "name = 'paper'\nsrcDir = 'Lean'\n")
  put('checks/Reading.lean', String.raw`import Proofs.Main
-- ---- \ref{thm:body} ----`)
  put('Lean/Proofs/Main.lean', 'def proof := 1\n')
  assert.ok(scanTexDependencyClosure('paper.tex', dir).files.includes('Lean/Proofs/Main.lean'))
})
