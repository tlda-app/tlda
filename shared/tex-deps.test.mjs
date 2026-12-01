import assert from 'node:assert/strict'
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createTexClosureMemo, scanTexDependencyClosure, symbolicCompanionAssociations } from './tex-deps.mjs'

test('Lean files associate backwards with all unique active labels, not their filename', () => {
  const sources = [
    { file: 'paper.tex', content: String.raw`\label{lemma:first} \label{eq:step} %\label{old:label}` },
    { file: '_site/draft.tex', content: String.raw`\label{lemma:first}` },
    { file: 'node_modules/paper.tex', content: String.raw`\label{eq:step}` },
  ]
  const companions = [{ file: 'checks/paper/unrelated-name.lean', content: String.raw`
import Mathlib
-- ---- \ref{lemma:first} (i) ----
-- > x = x
-- ---- \ref{eq:step} ----
-- > y = y
-- ---- \ref{old:label} ----
/- -- ---- \ref{not:active} ---- -/
` }]
  assert.deepEqual(symbolicCompanionAssociations(sources, companions, { mainFile: 'paper.tex' }), [
    { file: 'paper.tex', label: 'lemma:first', written: 'lemma:first', path: companions[0].file },
    { file: 'paper.tex', label: 'eq:step', written: 'eq:step', path: companions[0].file },
  ])
  assert.deepEqual(symbolicCompanionAssociations([...sources, { file: 'second.tex', content: String.raw`\label{lemma:first} \label{eq:step}` }], companions, { mainFile: 'paper.tex' }), [])
})

test('Lean admission follows reached labels from any checks/ folder and local imports, not Python', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-deps-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (file, text) => {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  put('paper.tex', String.raw`\input{body} % \label{commented}`)
  put('body.tex', String.raw`\label{lemma:bound}`)
  put('other.tex', String.raw`\label{lemma:other}`)
  put('checks/paper/reading.lean', String.raw`import Mathlib
import Support.Facts
-- ---- \ref{lemma:bound} (i) ----
-- > x = x
`)
  put('Support/Facts.lean', 'import Support.Base\n')
  put('Support/Base.lean', 'def exactFact := 1\n')
  put('Support/Unused.lean', 'def unrelated := 2\n')
  put('checks/other/reading.lean', String.raw`-- ---- \ref{lemma:other} ----`)
  put('checks/paper/commented.lean', String.raw`-- ---- \ref{commented} ----`)
  put('checks/old/reading.lean', String.raw`-- ---- \ref{lemma:bound} ----`)
  put('checks/paper/old.py', 'raise RuntimeError("must not execute or admit")\n')
  put('checks/verify_quotes.py', 'raise RuntimeError("not a Lean dependency")\n')
  // checks/old reads lemma:bound too: a folder name never decides ownership.
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).files, [
    'Support/Base.lean', 'Support/Facts.lean', 'body.tex', 'checks/old/reading.lean', 'checks/paper/reading.lean', 'paper.tex',
  ])
  assert.deepEqual(scanTexDependencyClosure('other.tex', dir).files, ['checks/other/reading.lean', 'other.tex'])
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir, { exclude: ['checks'] }).files, ['body.tex', 'paper.tex'])
})

test('an associated companion brings its Lean check record; an unassociated one does not', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-record-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (file, text) => {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  put('paper.tex', String.raw`\label{thm:a}`)
  put('checks/paper/claims.lean', String.raw`-- ---- \ref{thm:a} ----`)
  put('checks/paper/claims.lean.lean-check.json', '{}\n')
  put('checks/paper/other.lean', String.raw`-- ---- \ref{thm:elsewhere} ----`)
  put('checks/paper/other.lean.lean-check.json', '{}\n')
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).files, [
    'checks/paper/claims.lean', 'checks/paper/claims.lean.lean-check.json', 'paper.tex',
  ])
})

test('legal owner and import names follow ordinary exclusions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-authored-dirs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (file, content) => {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  const inputs = ['old/one', 'scratch/two', '.notes/three', 'private/four', '.quarto/five']
  put('paper.tex', inputs.map(name => '\\input{' + name + '}').join('\n'))
  for (const input of inputs) {
    const name = input.split('/')[1]
    put(input + '.tex', '\\label{' + name + '}')
    put('checks/' + name + '/.draft/reading.lean', 'public import old.Facts\nimport scratch.More private.Blocked _site.Build generated_cache.Build node_modules.Pkg\n-- ---- \\ref{' + name + '} ----\n')
  }
  for (const file of ['old/Facts', 'scratch/More', 'scratch/Unreached', 'private/Blocked', '_site/Build', 'generated_cache/Build', 'node_modules/Pkg']) put(file + '.lean', '')
  put('.closure', 'private\n')
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).assets, [
    'checks/one/.draft/reading.lean', 'checks/three/.draft/reading.lean', 'checks/two/.draft/reading.lean', 'old/Facts.lean', 'scratch/More.lean',
  ])
})

test('companion and support symlinks cannot admit bytes outside the project', t => {
  const parent = mkdtempSync(join(tmpdir(), 'tlda-lean-confined-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const dir = join(parent, 'project')
  mkdirSync(join(dir, 'checks/paper'), { recursive: true })
  writeFileSync(join(dir, 'paper.tex'), String.raw`\label{lemma:bound}`)
  writeFileSync(join(parent, 'outside.lean'), String.raw`-- ---- \ref{lemma:bound} ----`)
  symlinkSync(join(parent, 'outside.lean'), join(dir, 'checks/paper/outside.lean'))
  writeFileSync(join(dir, 'checks/paper/inside.lean'), String.raw`import Outside
-- ---- \ref{lemma:bound} ----`)
  symlinkSync(join(parent, 'outside.lean'), join(dir, 'Outside.lean'))
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).files, ['checks/paper/inside.lean', 'paper.tex'])
})

test('local document class and bibliography style belong to the TeX dependency closure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tex-deps-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'paper.tex'), String.raw`\documentclass[lineno]{biometrika}
\bibliographystyle{biometrika}
\begin{document}Paper\end{document}
`)
  writeFileSync(join(dir, 'biometrika.cls'), 'class\n')
  writeFileSync(join(dir, 'biometrika.bst'), 'style\n')

  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).files, [
    'biometrika.bst',
    'biometrika.cls',
    'paper.tex',
  ])
})

test('local class and package dependencies are followed transitively', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tex-deps-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'main.tex'), String.raw`\documentclass{local}\begin{document}x\end{document}`)
  writeFileSync(join(dir, 'local.cls'), String.raw`\RequirePackage{first}`)
  writeFileSync(join(dir, 'first.sty'), String.raw`\usepackage{second}`)
  writeFileSync(join(dir, 'second.sty'), '')

  const closure = scanTexDependencyClosure('main.tex', dir)
  assert.deepEqual(closure.files, ['first.sty', 'local.cls', 'main.tex', 'second.sty'])
  assert.deepEqual(closure.missing, [])
})

test('references in an included file may resolve from the project root', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tex-deps-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'main.tex'), String.raw`\input{sections/body}`)
  mkdirSync(join(dir, 'sections'))
  mkdirSync(join(dir, 'figures'))
  writeFileSync(join(dir, 'sections/body.tex'), String.raw`\includegraphics{figures/result}`)
  writeFileSync(join(dir, 'figures/result.pdf'), '')

  const closure = scanTexDependencyClosure('main.tex', dir)
  assert.deepEqual(closure.files, ['figures/result.pdf', 'main.tex', 'sections/body.tex'])
  assert.deepEqual(closure.missing, [])
})

// LaTeX resolves a reference against the COMPILATION directory — the main
// file's — and the resolver tried the including file's directory and the project
// root, which are the same thing as the compilation directory only when the main
// file sits at the project root. Every probe passed for that reason. One
// directory deeper, a figure referenced from a subfile resolved to nothing and
// was dropped from the revision, so it never reached the server. Most papers are
// shaped that way.
test('a figure referenced from a subfile resolves against the document root, not the project root', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tex-deps-nested-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'sub/sections'), { recursive: true })
  mkdirSync(join(dir, 'sub/figures'), { recursive: true })
  // The document root is one level down, which is the whole point.
  writeFileSync(join(dir, 'sub/paper.tex'), String.raw`\includegraphics{figures/cover.png}
\input{sections/body}`)
  writeFileSync(join(dir, 'sub/sections/body.tex'), String.raw`\includegraphics{figures/plot.png}`)
  // `cover` is the control: referenced from the root file, it resolved before
  // this fix and must still resolve after it. Without it a regression that
  // resolved nothing at all would still satisfy the assertion below.
  writeFileSync(join(dir, 'sub/figures/cover.png'), 'cover')
  writeFileSync(join(dir, 'sub/figures/plot.png'), 'plot')

  const closure = scanTexDependencyClosure('sub/paper.tex', dir)
  assert.deepEqual(closure.files, [
    'sub/figures/cover.png',
    'sub/figures/plot.png',
    'sub/paper.tex',
    'sub/sections/body.tex',
  ])
})

// Containment is a real boundary, not a convenience, and adding a resolution
// base must not open one. A reference that climbs out of the project is not a
// member however it is resolved.
test('a subfile reference that escapes the project is still not a member', t => {
  const parent = mkdtempSync(join(tmpdir(), 'tlda-tex-deps-escape-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const dir = join(parent, 'proj')
  mkdirSync(join(dir, 'sub/sections'), { recursive: true })
  // The escaping target MUST exist, and must sit just outside the project root,
  // or this test passes for the wrong reason: a reference to nothing is excluded
  // whether containment is enforced or not. Written this way the resolver's
  // project-root base resolves it to a real file at `../outside.png`, so only
  // the containment check can keep it out — and removing that check turns this
  // test red, which was verified.
  writeFileSync(join(parent, 'outside.png'), 'outside')
  writeFileSync(join(dir, 'sub/paper.tex'), String.raw`\input{sections/body}`)
  writeFileSync(join(dir, 'sub/sections/body.tex'), String.raw`\includegraphics{../outside.png}`)

  const closure = scanTexDependencyClosure('sub/paper.tex', dir)
  assert.deepEqual(closure.files, ['sub/paper.tex', 'sub/sections/body.tex'])
  assert.equal(closure.files.some(f => f.includes('outside')), false)
})

test('an SVG-authored figure excludes its generated PDF and bounding-box companions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tex-deps-svg-source-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'figures'))
  writeFileSync(join(dir, 'main.tex'), String.raw`\includegraphics{figures/errors-combined-error}`)
  writeFileSync(join(dir, 'figures/errors-combined-error.pdf'), '')
  writeFileSync(join(dir, 'figures/errors-combined-error.svg'), '<svg viewBox="0 0 100 100"/>')
  writeFileSync(join(dir, 'figures/errors-combined-error.bb'), '%%BoundingBox: 0 0 100 100\n')

  assert.deepEqual(scanTexDependencyClosure('main.tex', dir).files, [
    'figures/errors-combined-error.svg',
    'main.tex',
  ])
})

test('a bare label two independent roots define is refused; target/label chooses one', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-owners-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const owner of ['alpha', 'beta']) {
    mkdirSync(join(dir, 'checks', owner), { recursive: true })
    writeFileSync(join(dir, `${owner}.tex`), String.raw`\label{lemma:same} \label{eq:cross}`)
  }
  writeFileSync(join(dir, 'checks/bare.lean'), String.raw`-- ---- \ref{lemma:same} ----`)
  writeFileSync(join(dir, 'checks/alpha/qualified.lean'), String.raw`-- ---- \ref{beta/eq:cross} ----`)
  // One root alone has no rival: the bare label is its own.
  assert.deepEqual(scanTexDependencyClosure('alpha.tex', dir).files, ['alpha.tex', 'checks/bare.lean'])
  const documentRoots = ['alpha.tex', 'beta.tex']
  const seen = {}
  for (const owner of ['alpha', 'beta']) {
    const closure = scanTexDependencyClosure(`${owner}.tex`, dir, { documentRoots, onCompanions: found => { seen[owner] = found } })
    assert.deepEqual(closure.files, owner === 'beta' ? ['beta.tex', 'checks/alpha/qualified.lean'] : ['alpha.tex'])
    assert.deepEqual(seen[owner].refusals, [{ path: 'checks/bare.lean', line: 1, label: 'lemma:same', targets: ['alpha', 'beta'] }])
  }
  assert.deepEqual(seen.beta.associations, [{ file: 'beta.tex', label: 'eq:cross', written: 'beta/eq:cross', path: 'checks/alpha/qualified.lean' }])
  // A qualifier that names no target is part of the label.
  writeFileSync(join(dir, 'alpha.tex'), String.raw`\label{lemma:same} \label{fig/plot}`)
  writeFileSync(join(dir, 'checks/slash.lean'), String.raw`-- ---- \ref{fig/plot} ----`)
  assert.ok(scanTexDependencyClosure('alpha.tex', dir, { documentRoots }).files.includes('checks/slash.lean'))
  // Two roots with one basename share the target name, so it cannot choose.
  mkdirSync(join(dir, 'nested'))
  writeFileSync(join(dir, 'nested/alpha.tex'), String.raw`\label{eq:cross}`)
  writeFileSync(join(dir, 'checks/alpha/qualified.lean'), String.raw`-- ---- \ref{alpha/eq:cross} ----`)
  writeFileSync(join(dir, 'alpha.tex'), String.raw`\label{eq:cross}`)
  assert.ok(!scanTexDependencyClosure('alpha.tex', dir, { documentRoots: ['alpha.tex', 'nested/alpha.tex'] }).files.includes('checks/alpha/qualified.lean'))
})

test('public import follows the same confined local source closure as import', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-public-import-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'checks/paper'), { recursive: true })
  mkdirSync(join(dir, 'Support'))
  writeFileSync(join(dir, 'paper.tex'), String.raw`\label{lemma:bound}`)
  writeFileSync(join(dir, 'checks/paper/reading.lean'), String.raw`module
public import Support.Facts
-- public import Support.Unused
/- public import Support.Unused -/
-- ---- \ref{lemma:bound} ----`)
  writeFileSync(join(dir, 'Support/Facts.lean'), 'module\npublic import Support.Base\n')
  writeFileSync(join(dir, 'Support/Base.lean'), 'module\npublic def fact := 1\n')
  writeFileSync(join(dir, 'Support/Unused.lean'), 'module\npublic def unused := 2\n')
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).files,
    ['Support/Base.lean', 'Support/Facts.lean', 'checks/paper/reading.lean', 'paper.tex'])
  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir, { exclude: ['Support'] }).files,
    ['checks/paper/reading.lean', 'paper.tex'])
})

test('roots that reach one defining file both attach; distinct definitions collide', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-shared-source-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (file, content) => {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  put('supplementary_appendix.tex', String.raw`\input{appendix_e} \label{eq:overview}`)
  put('appendix_e.tex', String.raw`\label{lemma:fixture} \label{eq:second}`)
  put('independent.tex', String.raw`\label{lemma:fixture}`)
  put('checks/any-name.lean', String.raw`-- ---- \ref{lemma:fixture} (a) ----
-- ---- \ref{eq:second} (b) ----
-- ---- \ref{eq:overview} (c) ----`)
  const mainFile = 'supplementary_appendix.tex'
  const documentRoots = [mainFile, 'independent.tex']
  const found = {}
  const scan = document => scanTexDependencyClosure(document, dir, { documentRoots, onCompanions: readings => { found[document] = readings } })
  assert.deepEqual(scan(mainFile).assets, ['checks/any-name.lean'])
  assert.deepEqual(found[mainFile].associations.map(item => [item.file, item.label]), [['appendix_e.tex', 'eq:second'], [mainFile, 'eq:overview']])
  assert.deepEqual(found[mainFile].refusals.map(item => [item.label, item.targets]), [['lemma:fixture', ['independent', 'supplementary_appendix']]])
  assert.deepEqual(scan('independent.tex').assets, [], 'its only cited label is refused')
  // Both documents now reach the one file that defines lemma:fixture.
  put('independent.tex', String.raw`\input{appendix_e}`)
  for (const document of documentRoots) {
    delete found[document]
    assert.deepEqual(scan(document).assets, ['checks/any-name.lean'])
    assert.deepEqual(found[document].refusals, [])
    assert.ok(found[document].associations.some(item => item.label === 'lemma:fixture' && item.file === 'appendix_e.tex'))
  }
})

// A paper and its supplement read the same companions under checks/. Walked
// once per root, each root re-read, re-parsed and re-resolved every Lean file:
// on the Mini 2026-11-30 a settle of a paper with ~950 Lean files spent about
// 9 s per root doing it. One memo over an unchanged tree reads each once.
test('roots sharing one memo read each Lean file once and answer what separate walks answer', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-lean-memo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const put = (file, content) => {
    mkdirSync(join(dir, file, '..'), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
  put('paper.tex', String.raw`\label{thm:main}`)
  put('supplement.tex', String.raw`\label{lemma:aux}`)
  put('checks/lakefile.toml', 'name = "checks"\n')
  put('checks/Main.lean', 'import Lib.A\n-- ---- \\ref{thm:main} ----\n')
  put('checks/Aux.lean', 'import Lib.A\n-- ---- \\ref{lemma:aux} ----\n')
  put('checks/Lib/A.lean', 'import Lib.B\n')
  put('checks/Lib/B.lean', 'def b := 1\n')
  const documentRoots = ['paper.tex', 'supplement.tex']
  const separate = documentRoots.map(root => scanTexDependencyClosure(root, dir, { documentRoots }))
  const reads = new Map()
  const readFileSync = fs.readFileSync
  t.mock.method(fs, 'readFileSync', function (file, ...rest) {
    if (String(file).endsWith('.lean')) reads.set(String(file), (reads.get(String(file)) || 0) + 1)
    return readFileSync.call(this, file, ...rest)
  })
  const memo = createTexClosureMemo()
  const shared = documentRoots.map(root => scanTexDependencyClosure(root, dir, { documentRoots, memo }))
  assert.deepEqual(shared, separate)
  assert.ok(separate[0].files.includes('checks/Lib/B.lean') && separate[1].files.includes('checks/Lib/B.lean'), 'both roots reach the shared library')
  assert.equal(reads.size, 4, `every Lean file was read: ${[...reads.keys()].join(', ')}`)
  assert.deepEqual([...reads].filter(([, count]) => count > 1), [], 'no Lean file was read twice')
})

// Overleaf templates commonly keep figures in a folder named by \graphicspath
// and reference them by bare name. The closure followed only the directories
// LaTeX tries before the graphics path, so those figures never reached the
// project. `cover` is referenced with its folder and is the control: it
// resolved before and must still resolve.
test('figures found only through \\graphicspath belong to the closure', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tex-deps-graphicspath-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'figures'), { recursive: true })
  mkdirSync(join(dir, 'img/plots'), { recursive: true })
  // The declaration sits in an \input'd preamble that is scanned after the
  // first use, so the walk cannot resolve figures as it meets them.
  writeFileSync(join(dir, 'paper.tex'), String.raw`\input{preamble}
\includegraphics{figures/cover}
\includegraphics{plot}
\includegraphics[width=2in]{scatter.png}
% \graphicspath{{commented/}}`)
  writeFileSync(join(dir, 'preamble.tex'), String.raw`\graphicspath{ {figures/} {img/plots/} }`)
  writeFileSync(join(dir, 'figures/cover.pdf'), 'cover')
  writeFileSync(join(dir, 'figures/plot.pdf'), 'plot')
  writeFileSync(join(dir, 'img/plots/scatter.png'), 'scatter')
  mkdirSync(join(dir, 'commented'), { recursive: true })
  writeFileSync(join(dir, 'commented/unused.png'), 'unused')

  assert.deepEqual(scanTexDependencyClosure('paper.tex', dir).files, [
    'figures/cover.pdf',
    'figures/plot.pdf',
    'img/plots/scatter.png',
    'paper.tex',
    'preamble.tex',
  ])
})

// The import package: \import{dir}{file} resolves from the compilation
// directory, \subimport{dir}{file} from the including file's, and inside an
// imported file references are relative to that file. The from-variants
// (\inputfrom, \includefrom, \subinputfrom, \subincludefrom) take the same
// arguments.
test('\\import, \\subimport and the import package variants are followed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tex-deps-import-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'chapters/one/figs'), { recursive: true })
  mkdirSync(join(dir, 'chapters/two'), { recursive: true })
  mkdirSync(join(dir, 'appendix'), { recursive: true })
  writeFileSync(join(dir, 'paper.tex'), String.raw`\import{chapters/one/}{intro}
\inputfrom{appendix}{proofs.tex}`)
  writeFileSync(join(dir, 'chapters/one/intro.tex'), String.raw`\includegraphics{figs/diagram.png}
\subimport{../two/}{methods}
\subimport{parts/}{extra}`)
  // The decoy: the same relative path from the compilation directory. A
  // \subimport resolves from the including file, so this is not a member.
  mkdirSync(join(dir, 'parts'), { recursive: true })
  mkdirSync(join(dir, 'chapters/one/parts'), { recursive: true })
  writeFileSync(join(dir, 'parts/extra.tex'), 'decoy')
  writeFileSync(join(dir, 'chapters/one/parts/extra.tex'), 'extra')
  writeFileSync(join(dir, 'chapters/one/figs/diagram.png'), 'diagram')
  writeFileSync(join(dir, 'chapters/two/methods.tex'), String.raw`\subincludefrom{./}{details}`)
  writeFileSync(join(dir, 'chapters/two/details.tex'), 'details')
  writeFileSync(join(dir, 'appendix/proofs.tex'), 'proofs')

  const closure = scanTexDependencyClosure('paper.tex', dir)
  assert.deepEqual(closure.files, [
    'appendix/proofs.tex',
    'chapters/one/figs/diagram.png',
    'chapters/one/intro.tex',
    'chapters/one/parts/extra.tex',
    'chapters/two/details.tex',
    'chapters/two/methods.tex',
    'paper.tex',
  ])
  assert.deepEqual(closure.missing, [])
})
