import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'

import historyRoutes, { _latexdiffFullFiles, compareRenderSources, locateSemanticChanges, normalizeLatexdiffPair, runLatexdiffFiles } from '../server/routes/history.mjs'
import { PDF_EXPORT_RECIPE_VERSION, buildPdfExport, currentCtx, isStale, stripHyperrefNewlabels } from '../server/lib/ensure.mjs'
import { extractSynctex } from '../server/lib/build-runner.mjs'
import { clearSynctexCache, loadSynctex } from '../server/lib/synctex-query.mjs'
import { publishBuildInstance } from '../server/lib/build-dispatch.mjs'
import {
  closeProjectStore,
  createProject,
  initProjectStore,
  outputDir,
  projectDir,
  sourceDir,
  sourceLifecycleStore,
  updateProject,
} from '../server/lib/project-store.mjs'
import { closeAllRooms, initSyncRooms } from '../server/lib/sync-rooms.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function makeSynctexGz(inputs, records) {
  const sp = n => Math.round(n * 65536)
  return gzipSync([
    'SyncTeX Version:1',
    ...inputs.map((p, idx) => `Input:${idx + 1}:${p}`),
    'Unit:1',
    'Magnification:1000',
    '{1',
    ...records.map(r => `x${r.inputId},${r.line}:${sp(r.x)},${sp(r.y)}`),
    '}',
    '',
  ].join('\n'))
}

test('latexdiff preamble normalization: counterfactual fails on empty old vs full standalone new, repaired pair succeeds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-ldiff-preamble-'))
  const bin = join(root, 'bin')
  const oldPathEnv = process.env.PATH
  try {
    mkdirSync(bin, { recursive: true })
    // Fake latexdiff that enforces the real latexdiff preamble invariant:
    // "Either both texts must have preamble or neither text must have the preamble."
    const latexdiffBin = join(bin, 'latexdiff')
    writeFileSync(latexdiffBin, [
      '#!/usr/bin/env node',
      'const fs = require("fs");',
      'const args = process.argv.slice(2).filter(a => !a.startsWith("-"));',
      'const oldText = fs.readFileSync(args[0], "utf8");',
      'const newText = fs.readFileSync(args[1], "utf8");',
      'const hasPreamble = s => { const i = s.indexOf("\\\\begin{document}"); return i > 0; };',
      'if (hasPreamble(oldText) !== hasPreamble(newText)) {',
      '  process.stderr.write("Either both texts must have preamble or neither text must have the preamble.\\n");',
      '  process.exit(255);',
      '}',
      'process.stdout.write("\\\\DIFaddbegin \\\\DIFadd{Response to Referee 1} \\\\DIFaddend\\n");',
      '',
    ].join('\n'))
    chmodSync(latexdiffBin, 0o755)
    process.env.PATH = `${bin}:${oldPathEnv}`

    const standaloneNew = [
      '\\documentclass[11pt]{article}',
      '\\usepackage{amsmath}',
      '\\begin{document}',
      'Response to Referee 1',
      '\\end{document}',
      '',
    ].join('\n')

    // Counterfactual: passing raw empty historical file against standalone new file fails with 255
    const rawOldFile = join(root, 'raw-old.tex')
    const rawNewFile = join(root, 'raw-new.tex')
    writeFileSync(rawOldFile, '')
    writeFileSync(rawNewFile, standaloneNew)
    await assert.rejects(
      runLatexdiffFiles(rawOldFile, rawNewFile),
      err => /Either both texts must have preamble or neither text must have the preamble/.test(err.stderr || err.message),
      'counterfactual must fail when empty old file lacks preamble against standalone new file',
    )

    // Repaired path: _latexdiffFullFiles normalizes the empty side with a matching preamble + empty body
    const { addTexts, delTexts } = await _latexdiffFullFiles('', standaloneNew)
    assert.deepEqual(addTexts, ['Response to Referee 1'])
    assert.deepEqual(delTexts, [])

    // Fragment inputs without \begin{document} (e.g. \input files or .bbl) stay preamble-free on both sides
    const fragPair = normalizeLatexdiffPair('', '\\bibitem{cui2023} Cui et al. (2023).\n')
    assert.equal(fragPair.oldText, '')
    assert.ok(!fragPair.oldText.includes('\\begin{document}'))
  } finally {
    process.env.PATH = oldPathEnv
    rmSync(root, { recursive: true, force: true })
  }
})

test('stripHyperrefNewlabels converts 5-tuple PRETEX hyperref aux labels to 2-tuple for non-hyperref xr exports', () => {
  const cachedDviAux = [
    '\\relax',
    '\\providecommand\\hyper@newdestlabel[2]{}',
    '\\newlabel{sec:discrete_counter_surv_details}{{A}{1}{Discrete and Counterfactual Survival Analysis}{appendix.Alph1}{}}',
    '\\newlabel{subsec:sim-sensitivity-undersampling}{{E.3.3}{19}{Sensitivity to undersampling}{subsubsection.Alph5.3.3}{}}',
    '\\newlabel{subsec:sim-sensitivity-sigma}{{E.3.5}{20}{Sensitivity to $\\sigma $ and the {balancing} norm}{subsubsection.Alph5.3.5}{}}',
    '\\newlabel{eq:1}{{\\textup {(\\ignorespaces 1\\unskip \\@@italiccorr )}}{3}{Introduction}{equation.1.1}{}}',
    '\\newlabel{thm:already-two}{{1}{4}}[Theorem]',
    '',
  ].join('\n')

  // Counterfactual: raw cached aux contains the hyperref title and anchor groups that print in non-hyperref xr
  assert.match(cachedDviAux, /Sensitivity to undersampling/)
  assert.match(cachedDviAux, /subsubsection\.Alph5\.3\.3/)
  assert.match(cachedDviAux, /appendix\.Alph1/)

  const cleaned = stripHyperrefNewlabels(cachedDviAux)
  assert.doesNotMatch(cleaned, /Sensitivity to undersampling/)
  assert.doesNotMatch(cleaned, /subsubsection\.Alph5\.3\.3/)
  assert.doesNotMatch(cleaned, /appendix\.Alph1/)
  assert.match(cleaned, /\\newlabel\{sec:discrete_counter_surv_details\}\{\{A\}\{1\}\}/)
  assert.match(cleaned, /\\newlabel\{subsec:sim-sensitivity-undersampling\}\{\{E\.3\.3\}\{19\}\}/)
  assert.match(cleaned, /\\newlabel\{subsec:sim-sensitivity-sigma\}\{\{E\.3\.5\}\{20\}\}/)
  assert.match(cleaned, /\\newlabel\{eq:1\}\{\{\\textup \{\(\\ignorespaces 1\\unskip \\@@italiccorr \)\}\}\{3\}\}/)
  assert.match(cleaned, /\\newlabel\{thm:already-two\}\{\{1\}\{4\}\}\[Theorem\]/)
})

test('loadSynctex and diff-region read coherent synctex + bbl from outputDir when source mirror was refreshed, and carryLiveRenderMapsIntoStagedSource preserves source maps on source-only publish', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'tlda-synctex-output-coherence-'))
  const projects = join(root, 'projects')
  const bin = join(root, 'bin')
  const oldPath = process.env.PATH
  let server

  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    process.env.PATH = oldPath
    closeAllRooms()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })

  await initProjectStore(projects)
  initSyncRooms(projects)
  await createProject({
    name: 'coherence-fixture',
    mainFile: 'arXiv_v2.tex',
    format: 'svg',
  })
  await updateProject('coherence-fixture', {
    targets: [
      { texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex', pages: 1 },
      { texBase: 'response-letter', mainFile: 'reviews/response-letter.tex', pages: 1 },
    ],
  })

  const srcDir = sourceDir('coherence-fixture')
  const outDir = outputDir('coherence-fixture')
  mkdirSync(join(srcDir, 'reviews'), { recursive: true })
  mkdirSync(outDir, { recursive: true })

  const currentTex = '\\documentclass{article}\n\\begin{document}\nUpdated main text.\n\\end{document}\n'
  const currentBbl = '\\begin{thebibliography}{1}\n\\bibitem{cui2023} Cui et al. (2023) New.\n\\end{thebibliography}\n'
  writeFileSync(join(srcDir, 'arXiv_v2.tex'), currentTex)

  // Counterfactual first: neither sourceDir nor outputDir has synctex -> loadSynctex returns null
  clearSynctexCache('coherence-fixture')
  assert.equal(await loadSynctex('coherence-fixture', 'arXiv_v2'), null)

  // Populate synctex + bbl ONLY in outputDir (simulating a state where source/ had no mirror files)
  const synctexBytes = makeSynctexGz(
    [join(srcDir, 'arXiv_v2.tex'), join(outDir, 'arXiv_v2.bbl')],
    [
      { inputId: 1, line: 3, x: 100, y: 100 },
      { inputId: 2, line: 2, x: 100, y: 200 },
    ],
  )
  writeFileSync(join(outDir, 'arXiv_v2.dvi'), 'dvi-bytes')
  writeFileSync(join(outDir, 'arXiv_v2.synctex.gz'), synctexBytes)
  writeFileSync(join(outDir, 'arXiv_v2.bbl'), currentBbl)

  const loadedFromOut = await loadSynctex('coherence-fixture', 'arXiv_v2')
  assert.ok(loadedFromOut, 'loadSynctex must fall back to outputDir when source mirror lacks synctex.gz')
  assert.equal(loadedFromOut.synctexPath, join(outDir, 'arXiv_v2.synctex.gz'))

  // Set up shadow-repo historical version with both .tex and .bbl
  const repo = join(projectDir('coherence-fixture'), 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'test@example.invalid'])
  git(repo, ['config', 'user.name', 'test'])
  const histTex = '\\documentclass{article}\n\\begin{document}\nOld main text.\n\\end{document}\n'
  const histBbl = '\\begin{thebibliography}{1}\n\\bibitem{cui2023} Cui et al. (2023) Old.\n\\end{thebibliography}\n'
  writeFileSync(join(repo, 'arXiv_v2.tex'), histTex)
  git(repo, ['add', 'arXiv_v2.tex'])
  git(repo, ['commit', '-m', 'historical'])
  const hash7 = git(repo, ['rev-parse', '--short=7', 'HEAD'])

  const histDir = join(projectDir('coherence-fixture'), 'history', `shadow-${hash7}`)
  mkdirSync(histDir, { recursive: true })
  writeFileSync(join(histDir, 'arXiv_v2.dvi'), 'hist-dvi')
  writeFileSync(join(histDir, 'arXiv_v2.meta.json'), JSON.stringify({ pages: 1 }))
  writeFileSync(join(histDir, 'arXiv_v2.bbl'), histBbl)
  writeFileSync(join(histDir, 'arXiv_v2-lookup.json'), JSON.stringify({
    meta: { version: 2 },
    lines: { 3: { page: 1, x: 100, y: 100 } },
  }))
  writeFileSync(join(histDir, 'arXiv_v2.synctex.gz'), makeSynctexGz(
    [join(root, 'hist', 'arXiv_v2.tex'), join(histDir, 'arXiv_v2.bbl')],
    [
      { inputId: 1, line: 3, x: 100, y: 100 },
      { inputId: 2, line: 2, x: 100, y: 200 },
    ],
  ))

  mkdirSync(bin, { recursive: true })
  const latexdiffBin = join(bin, 'latexdiff')
  const semanticStub = [
    '#!/usr/bin/env node',
    'const fs = require("node:fs")',
    'const input = fs.readFileSync(process.argv.at(-1), "utf8")',
    'const added = input.includes("Updated main text") ? "Updated" : "New"',
    'console.log("\\DIFdel{Old}\\DIFadd{" + added + "}")',
  ].join('\n')
  writeFileSync(latexdiffBin, semanticStub)
  chmodSync(latexdiffBin, 0o755)
  process.env.PATH = `${bin}:${oldPath}`

  const app = express()
  app.use(express.json())
  app.use('/api/projects/:name/history', historyRoutes)
  server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const { port } = server.address()

  // Query diff-region covering both .tex and .bbl regions (y=80..220) while source/ has NO synctex.gz or .bbl
  const res = await fetch(`http://127.0.0.1:${port}/api/projects/coherence-fixture/history/diff-region`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hash7, page: 1, pdfYMin: 80, pdfYMax: 220, publish: false,
    }),
  })
  const text = await res.text()
  assert.equal(res.status, 200, `diff-region on .tex + .bbl region should succeed via outputDir pair: ${text}`)

  // Simulate an on-demand page/PDF write into outputDir after synctex was cached from outputDir:
  // outputDir mtime advances while arXiv_v2.synctex.gz and arXiv_v2.bbl inodes/mtimes stay unchanged.
  writeFileSync(join(outDir, 'page-1.svg'), '<svg/>')
  const resAfterOutputWrite = await fetch(`http://127.0.0.1:${port}/api/projects/coherence-fixture/history/diff-region`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hash7, page: 1, pdfYMin: 180, pdfYMax: 220, publish: false,
    }),
  })
  const textAfterOutputWrite = await resAfterOutputWrite.text()
  assert.equal(resAfterOutputWrite.status, 200, `outputDir fallback must not return permanent 409 stale-read after on-demand write: ${textAfterOutputWrite}`)

  writeFileSync(latexdiffBin, '#!/bin/sh\necho \'\\DIFdel{absent old}\\DIFadd{absent new}\'\n')
  const incomplete = await fetch(`http://127.0.0.1:${port}/api/projects/coherence-fixture/history/diff-region`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash7, page: 1, pdfYMin: 80, pdfYMax: 220, publish: false }),
  })
  assert.equal(incomplete.status, 422)
  const failure = await incomplete.json()
  assert.match(failure.detail, /arXiv_v2.tex.*additions 0\/1, deletions 0\/1/)
  assert.equal(failure.coverage.deletions.unmatched[0].index, 0)
  assert.equal(failure.shapes, undefined)
  writeFileSync(latexdiffBin, semanticStub)

  // Show diff must distinguish an exactly located source edit without printed
  // geometry from a page with no changes. Only line 3 has manuscript geometry.
  writeFileSync(join(srcDir, 'arXiv_v2.tex'), currentTex.replace('\\begin{document}', '\\title{Coastal survey}\n\\begin{document}'))
  writeFileSync(latexdiffBin, "#!/bin/sh\nprintf '%s\\n' '\\DIFadd{Coastal survey}'\n")
  const missingGeometry = await fetch(`http://127.0.0.1:${port}/api/projects/coherence-fixture/history/diff-region`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash7, page: 1, pdfYMin: 85, pdfYMax: 115, publish: false, triggerId: `whole-doc:${hash7}` }),
  })
  assert.equal(missingGeometry.status, 422)
  const missing = await missingGeometry.json()
  assert.match(missing.detail, /current.*arXiv_v2\.tex:2.*SyncTeX/i)
  assert.equal(missing.shapes, undefined)
  writeFileSync(latexdiffBin, semanticStub)

  // Compare the same source and bibliography through the region request itself.
  writeFileSync(join(srcDir, 'arXiv_v2.tex'), histTex)
  writeFileSync(join(outDir, 'arXiv_v2.bbl'), histBbl)
  const identicalRegion = await fetch(`http://127.0.0.1:${port}/api/projects/coherence-fixture/history/diff-region`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash7, page: 1, pdfYMin: 80, pdfYMax: 220, publish: false }),
  })
  assert.equal(identicalRegion.status, 200)
  assert.deepEqual(await identicalRegion.json(), { shapeIds: [], shapes: [] })
  // Equal author source and a retained historical BBL do not establish the
  // generated bytes consumed by the current render.
  rmSync(join(outDir, 'arXiv_v2.bbl'))
  const unpublishedBbl = await fetch(`http://127.0.0.1:${port}/api/projects/coherence-fixture/history/diff-region`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hash7, page: 1, pdfYMin: 180, pdfYMax: 220, publish: false, triggerId: `whole-doc:${hash7}` }),
  })
  assert.equal(unpublishedBbl.status, 404)
  assert.equal((await unpublishedBbl.json()).unsupported, 'bbl-not-published')
  writeFileSync(join(srcDir, 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(outDir, 'arXiv_v2.bbl'), currentBbl)

  // Verify extractSynctex publishes and removes output/<texBase>.bbl alongside output/<texBase>.synctex.gz
  const extractRoot = mkdtempSync(join(root, 'extract-synctex-'))
  const exSrc = join(extractRoot, 'source')
  const exBuild = join(extractRoot, 'build')
  const exOut = join(extractRoot, 'output')
  mkdirSync(exSrc, { recursive: true })
  mkdirSync(exBuild, { recursive: true })
  mkdirSync(exOut, { recursive: true })
  writeFileSync(join(exSrc, 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(exBuild, 'arXiv_v2.synctex.gz'), synctexBytes)
  writeFileSync(join(exBuild, 'arXiv_v2.bbl'), currentBbl)
  const fakeRun = async () => {
    writeFileSync(join(exBuild, 'lookup.json'), JSON.stringify({ meta: { version: 2 }, lines: { 3: { page: 1, x: 100, y: 100 } } }))
  }
  const exOkWithBbl = await extractSynctex({
    texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex',
    srcDir: exSrc, buildDir: exBuild, outDir: exOut,
    addLog: () => {}, run: fakeRun,
  })
  assert.equal(exOkWithBbl, true)
  assert.equal(readFileSync(join(exOut, 'arXiv_v2.bbl'), 'utf8'), currentBbl, 'extractSynctex must publish output/<texBase>.bbl')
  assert.ok(existsSync(join(exOut, 'arXiv_v2.synctex.gz')), 'extractSynctex must publish output/<texBase>.synctex.gz')

  // Now remove buildDir/<texBase>.bbl and rerun extractSynctex -> stale output/<texBase>.bbl is removed
  rmSync(join(exBuild, 'arXiv_v2.bbl'))
  const exOkWithoutBbl = await extractSynctex({
    texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex',
    srcDir: exSrc, buildDir: exBuild, outDir: exOut,
    addLog: () => {}, run: fakeRun,
  })
  assert.equal(exOkWithoutBbl, true)
  assert.equal(existsSync(join(exOut, 'arXiv_v2.bbl')), false, 'extractSynctex must remove stale output/<texBase>.bbl when target has no .bbl')

  // Verify PDF_EXPORT_RECIPE_VERSION staleness rule and buildPdfExport wiring (non-hyperref vs hyperref + Latin-1 byte preservation)
  await updateProject('coherence-fixture', {
    targets: [
      { texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex', pages: 1 },
      { texBase: 'supplement', mainFile: 'supplement.tex', pages: 1 },
      { texBase: 'response-letter', mainFile: 'reviews/response-letter.tex', pages: 1 },
    ],
  })
  writeFileSync(join(srcDir, 'supplement.tex'), currentTex)
  const cacheDir = join(projectDir('coherence-fixture'), 'build-cache')
  mkdirSync(cacheDir, { recursive: true })
  // Include a raw Latin-1 byte (0xe9 = é in ISO-8859-1, invalid standalone UTF-8) in companion supplement.aux
  const latin1CompanionAux = Buffer.concat([
    Buffer.from('\\relax\n\\providecommand\\hyper@newdestlabel[2]{}\n% Caf', 'latin1'),
    Buffer.from([0xe9]),
    Buffer.from('\n\\newlabel{subsec:sim-sensitivity-undersampling}{{E.3.3}{19}{Sensitivity to undersampling}{subsubsection.Alph5.3.3}{}}\n', 'latin1'),
  ])
  writeFileSync(join(cacheDir, 'supplement.aux'), latin1CompanionAux)
  writeFileSync(join(cacheDir, 'arXiv_v2.aux'), '\\relax\n\\providecommand\\hyper@newdestlabel[2]{}\n\\newlabel{sec:intro}{{1}{1}{Intro}{section.1}{}}\n')

  // Stub latexmk and pdflatex in bin/ to record the companion supplement.aux seen on each pass
  const latexmkBin = join(bin, 'latexmk')
  const pdflatexBin = join(bin, 'pdflatex')
  writeFileSync(latexmkBin, [
    '#!/usr/bin/env node',
    'const fs = require("fs"), path = require("path");',
    'const outArg = process.argv.find(a => a.startsWith("-output-directory="));',
    'const outDir = outArg.slice("-output-directory=".length);',
    'const texFile = process.argv[process.argv.length - 1];',
    'const texBase = path.basename(texFile, ".tex");',
    'const useHyperref = process.env.TEST_TARGET_HYPERREF === "1";',
    'fs.writeFileSync(path.join(outDir, texBase + ".aux"), useHyperref ? "\\\\relax\\n\\\\providecommand\\\\hyper@newdestlabel[2]{}\\n" : "\\\\relax\\n");',
    'fs.copyFileSync(path.join(outDir, "supplement.aux"), path.join(outDir, "supplement-after-latexmk.aux"));',
    'fs.writeFileSync(path.join(outDir, texBase + ".pdf"), "%PDF-1.4 latexmk-pass\\n");',
  ].join('\n'))
  writeFileSync(pdflatexBin, [
    '#!/usr/bin/env node',
    'const fs = require("fs"), path = require("path");',
    'const outArg = process.argv.find(a => a.startsWith("-output-directory="));',
    'const outDir = outArg.slice("-output-directory=".length);',
    'const texFile = process.argv[process.argv.length - 1];',
    'const texBase = path.basename(texFile, ".tex");',
    'const suppBuf = fs.readFileSync(path.join(outDir, "supplement.aux"));',
    'fs.writeFileSync(path.join(outDir, texBase + ".pdf"), Buffer.concat([Buffer.from("%PDF-1.4 pdflatex-rerun\\n"), suppBuf]));',
  ].join('\n'))
  chmodSync(latexmkBin, 0o755)
  chmodSync(pdflatexBin, 0o755)

  const pdfCtx = currentCtx('coherence-fixture', 'arXiv_v2')
  const exportedPdfPath = join(outDir, 'arXiv_v2.pdf')
  writeFileSync(exportedPdfPath, '%PDF-1.4 pre-existing-contaminated\n')
  assert.equal(isStale(pdfCtx, 'arXiv_v2.pdf', []), true, 'PDF without .recipe.json must be stale')
  writeFileSync(`${exportedPdfPath}.recipe.json`, JSON.stringify({ version: PDF_EXPORT_RECIPE_VERSION - 1 }))
  assert.equal(isStale(pdfCtx, 'arXiv_v2.pdf', []), true, 'PDF with older recipe version must be stale')

  // Case A: Non-hyperref target (arXiv_v2) -> strips companion supplement.aux (preserving 0xe9 byte) and reruns pdflatex
  process.env.TEST_TARGET_HYPERREF = '0'
  await buildPdfExport(pdfCtx, 'arXiv_v2.pdf')
  assert.equal(isStale(pdfCtx, 'arXiv_v2.pdf', []), false, 'Exported PDF with current PDF_EXPORT_RECIPE_VERSION must not be stale')
  const exportedNonHyperBuf = readFileSync(exportedPdfPath)
  const exportedNonHyperLatin1 = exportedNonHyperBuf.toString('latin1')
  assert.match(exportedNonHyperLatin1, /^%PDF-1\.4 pdflatex-rerun\n/, 'Non-hyperref export must rerun pdflatex after stripping companion .aux')
  assert.match(exportedNonHyperLatin1, /\\newlabel\{subsec:sim-sensitivity-undersampling\}\{\{E\.3\.3\}\{19\}\}/)
  assert.doesNotMatch(exportedNonHyperLatin1, /Sensitivity to undersampling/)
  assert.ok(exportedNonHyperBuf.includes(Buffer.from([0xe9])), 'Latin-1 byte 0xe9 in companion .aux must be preserved without UTF-8 replacement')

  // Case B: Hyperref target -> keeps 5-tuple companion supplement.aux intact without stripping or rerunning pdflatex
  process.env.TEST_TARGET_HYPERREF = '1'
  await buildPdfExport(pdfCtx, 'arXiv_v2.pdf')
  delete process.env.TEST_TARGET_HYPERREF
  const exportedHyperLatin1 = readFileSync(exportedPdfPath, 'latin1')
  assert.match(exportedHyperLatin1, /^%PDF-1\.4 latexmk-pass\n/, 'Hyperref export must keep companion .aux untouched without extra rerun')

  // Also verify carryLiveRenderMapsIntoStagedSource during ['source']-only publishBuildInstance
  const lifecycle = await sourceLifecycleStore('coherence-fixture')
  const gitRepo = await lifecycle.gitRepository()
  // Seed live source/ with generated maps as extractSynctex does
  writeFileSync(join(srcDir, 'arXiv_v2.synctex.gz'), synctexBytes)
  writeFileSync(join(srcDir, 'arXiv_v2.bbl'), currentBbl)
  writeFileSync(join(srcDir, 'reviews', 'response-letter.synctex.gz'), synctexBytes)

  // Commit a revision to the project's git repository and run a ['source']-only publication
  const work = mkdtempSync(join(root, 'git-work-'))
  git(work, ['init'])
  git(work, ['config', 'user.email', 'test@example.invalid'])
  git(work, ['config', 'user.name', 'test'])
  writeFileSync(join(work, 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(work, 'referee-index.md'), '# Updated index\n')
  git(work, ['add', '.'])
  git(work, ['commit', '-m', 'markdown-only update'])
  const rev = git(work, ['rev-parse', 'HEAD'])
  git(work, ['push', gitRepo.gitDir, `${rev}:refs/proposals/${rev}`])

  // Stage an instanceProject that has only git source files (no .synctex.gz or .bbl)
  const instanceProject = join(root, 'instance-project')
  mkdirSync(join(instanceProject, 'source', 'reviews'), { recursive: true })
  writeFileSync(join(instanceProject, 'source', 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(instanceProject, 'source', 'referee-index.md'), '# Updated index\n')
  writeFileSync(join(instanceProject, 'source', 'reviews', 'response-letter.tex'), currentTex)

  const pubResult = await publishBuildInstance('coherence-fixture', rev, 1, instanceProject, [], ['source'], {})
  assert.equal(pubResult.published, true)
  assert.ok(existsSync(join(srcDir, 'arXiv_v2.synctex.gz')), 'arXiv_v2.synctex.gz must survive source-only publish')
  assert.ok(existsSync(join(srcDir, 'arXiv_v2.bbl')), 'arXiv_v2.bbl must survive source-only publish')
  assert.ok(existsSync(join(srcDir, 'reviews', 'response-letter.synctex.gz')), 'nested response-letter.synctex.gz must survive source-only publish')
  assert.equal(readFileSync(join(srcDir, 'referee-index.md'), 'utf8'), '# Updated index\n')

  // Edge case: if reviews/ directory in old source becomes a plain file in the new revision
  // (removing response-letter.tex), publishBuildInstance must not throw or carry response-letter.synctex.gz;
  // and if supplement.bbl was git-tracked in the previous head and deleted in the new revision,
  // carryLiveRenderMapsIntoStagedSource must not copy it back.
  writeFileSync(join(srcDir, 'supplement.bbl'), currentBbl)
  writeFileSync(join(work, 'supplement.tex'), currentTex)
  writeFileSync(join(work, 'supplement.bbl'), currentBbl)
  git(work, ['add', '.'])
  git(work, ['commit', '-m', 'track supplement.bbl'])
  const revTrackedBbl = git(work, ['rev-parse', 'HEAD'])
  git(work, ['push', gitRepo.gitDir, `${revTrackedBbl}:refs/proposals/${revTrackedBbl}`])
  const instanceTrackedBbl = join(root, 'instance-tracked-bbl')
  mkdirSync(join(instanceTrackedBbl, 'source', 'reviews'), { recursive: true })
  writeFileSync(join(instanceTrackedBbl, 'source', 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(instanceTrackedBbl, 'source', 'supplement.tex'), currentTex)
  writeFileSync(join(instanceTrackedBbl, 'source', 'supplement.bbl'), currentBbl)
  writeFileSync(join(instanceTrackedBbl, 'source', 'reviews', 'response-letter.tex'), currentTex)
  const pubTrackedBbl = await publishBuildInstance('coherence-fixture', revTrackedBbl, 2, instanceTrackedBbl, [], ['source'], {})
  assert.equal(pubTrackedBbl.published, true)

  rmSync(join(work, 'referee-index.md'))
  rmSync(join(work, 'supplement.bbl'))
  writeFileSync(join(work, 'reviews'), 'now a plain file\n')
  git(work, ['add', '-A'])
  git(work, ['commit', '-m', 'reviews dir replaced with file and tracked supplement.bbl deleted'])
  const rev2 = git(work, ['rev-parse', 'HEAD'])
  git(work, ['push', gitRepo.gitDir, `${rev2}:refs/proposals/${rev2}`])

  const instanceProject2 = join(root, 'instance-project-2')
  mkdirSync(join(instanceProject2, 'source'), { recursive: true })
  writeFileSync(join(instanceProject2, 'source', 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(instanceProject2, 'source', 'supplement.tex'), currentTex)
  writeFileSync(join(instanceProject2, 'source', 'reviews'), 'now a plain file\n')

  const pubResult2 = await publishBuildInstance('coherence-fixture', rev2, 3, instanceProject2, [], ['source'], {})
  assert.equal(pubResult2.published, true)
  assert.equal(readFileSync(join(srcDir, 'reviews'), 'utf8'), 'now a plain file\n')
  assert.ok(existsSync(join(srcDir, 'arXiv_v2.synctex.gz')))
  assert.equal(existsSync(join(srcDir, 'supplement.bbl')), false, 'git-tracked .bbl deleted in new revision must not be carried back')

  // Verify a non-LaTeX deck (format: 'html') source-only publish skips the carry completely
  await createProject({
    name: 'deck-fixture',
    mainFile: 'slides.qmd',
    format: 'html',
  })
  const deckSrcDir = sourceDir('deck-fixture')
  writeFileSync(join(deckSrcDir, 'slides.qmd'), '# Slides\n')
  writeFileSync(join(deckSrcDir, 'slides.synctex.gz'), synctexBytes)
  const deckLifecycle = await sourceLifecycleStore('deck-fixture')
  const deckGitRepo = await deckLifecycle.gitRepository()
  const deckWork = mkdtempSync(join(root, 'deck-work-'))
  git(deckWork, ['init'])
  git(deckWork, ['config', 'user.email', 'test@example.invalid'])
  git(deckWork, ['config', 'user.name', 'test'])
  writeFileSync(join(deckWork, 'slides.qmd'), '# Slides v2\n')
  git(deckWork, ['add', '.'])
  git(deckWork, ['commit', '-m', 'deck update'])
  const deckRev = git(deckWork, ['rev-parse', 'HEAD'])
  git(deckWork, ['push', deckGitRepo.gitDir, `${deckRev}:refs/proposals/${deckRev}`])

  const deckInstance = join(root, 'deck-instance')
  mkdirSync(join(deckInstance, 'source'), { recursive: true })
  writeFileSync(join(deckInstance, 'source', 'slides.qmd'), '# Slides v2\n')
  const deckPub = await publishBuildInstance('deck-fixture', deckRev, 1, deckInstance, [], ['source'], {})
  assert.equal(deckPub.published, true)
  assert.equal(existsSync(join(deckSrcDir, 'slides.synctex.gz')), false, 'HTML deck source-only publish must not run LaTeX map carry')
  assert.equal(readFileSync(join(deckSrcDir, 'slides.qmd'), 'utf8'), '# Slides v2\n')
})

test('identical TeX produces zero changes without launching latexdiff', async () => {
  const tex = '\\documentclass{article}\n\\begin{document}\nIdentical text.\n\\end{document}'
  assert.deepEqual(await _latexdiffFullFiles(tex, tex), { addTexts: [], delTexts: [] })
})

test('standalone layout, title and float edits map only their authored text', async t => {
  try { execFileSync('latexdiff', ['--version'], { stdio: 'ignore' }) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    t.skip('requires latexdiff')
    return
  }
  const recent = '\\documentclass{article}\n\\begin{document}\n\\title{Coastal survey}\nSome text.\n\\end{document}\n'
  const current = recent.replace('Some text.', '\\clearpage\n\\null\n\\newpage\nSome text.')
  assert.deepEqual(await _latexdiffFullFiles(recent, current, true), { addedSpans: [], deletedSpans: [] })
  const older = recent.replace('Coastal survey', 'Northern Coastal survey')
  assert.deepEqual(await _latexdiffFullFiles(older, current, true), {
    addedSpans: [], deletedSpans: [{ lineNum: 3, colStart: 7, colEnd: 15 }],
  })
  const caption = recent.replace('Some text.', '\\begin{figure}\n\\caption{A wide map.}\n\\end{figure}')
  assert.deepEqual(await _latexdiffFullFiles(caption, caption.replace('wide', 'narrow'), true), {
    addedSpans: [{ lineNum: 5, colStart: 11, colEnd: 17 }],
    deletedSpans: [{ lineNum: 5, colStart: 11, colEnd: 15 }],
  })
})

test('ordered repeated multiline additions and deletions map to distinct original columns', () => {
  for (const token of ['added', 'deleted']) {
    const line = token + ' phrase'
    const source = [line, line, ' second', line, '\tsecond'].join('\n')
    const ranges = new Map([1, 2, 3, 4].map(i => [i, [[0, 4]]]))
    const phrase = line + ' second'
    const result = locateSemanticChanges([phrase, phrase], source, ranges)
    assert.equal(result.mapped, 2)
    assert.deepEqual(result.spans.map(span => [span.lineNum, span.colStart, span.colEnd]),
      [[2, 0, line.length], [3, 0, 7], [4, 0, line.length], [5, 0, 7]])
    assert.equal(locateSemanticChanges([phrase], source, ranges).unmatched.length, 1)
  }
})

test('full latexdiff context identifies overlapping repeated phrases in each input', async t => {
  try { execFileSync('latexdiff', ['--version'], { stdio: 'ignore' }) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    return t.skip('requires latexdiff')
  }
  const old = 'One: the red bead.\nTwo: the red bead.\nEnd: the red bead.'
  const current = 'One: a blue bead and the red cube.\nTwo: the red cube.\nEnd: the red bead.'
  assert.deepEqual(await compareRenderSources({}, old, current), {
    deletedSpans: [{ lineNum: 1, colStart: 5, colEnd: 17 }, { lineNum: 2, colStart: 13, colEnd: 17 }],
    addedSpans: [{ lineNum: 1, colStart: 5, colEnd: 33 }, { lineNum: 2, colStart: 13, colEnd: 17 }],
  })
})

test('rewritten whitespace in multiline deletion markers maps to authored columns', async t => {
  try { execFileSync('latexdiff', ['--version'], { stdio: 'ignore' }) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    return t.skip('requires latexdiff')
  }
  const old = 'The brass clamp: it closes.\nIn the lip, the seal slips.\nThe upper clasp: it opens.'
  const current = 'No clamp.\nOn the lip the seal slips;\nthe upper clasp opens.'
  assert.deepEqual(await compareRenderSources({}, old, current), {
    deletedSpans: [
      { lineNum: 1, colStart: 0, colEnd: 27 }, { lineNum: 2, colStart: 0, colEnd: 11 },
      { lineNum: 2, colStart: 26, colEnd: 27 }, { lineNum: 3, colStart: 0, colEnd: 19 },
    ],
    addedSpans: [
      { lineNum: 1, colStart: 0, colEnd: 9 }, { lineNum: 2, colStart: 0, colEnd: 10 },
      { lineNum: 2, colStart: 25, colEnd: 26 }, { lineNum: 3, colStart: 0, colEnd: 15 },
    ],
  })
})

test('recovery requires complete ordered projections and changed tokens on both sides', async t => {
  const bin = mkdtempSync(join(tmpdir(), 'tlda-marked-source-'))
  const previous = process.env.PATH
  process.env.PATH = `${bin}:${previous}`
  t.after(() => { process.env.PATH = previous; rmSync(bin, { recursive: true, force: true }) })
  const command = join(bin, 'latexdiff')
  writeFileSync(command, '#!/usr/bin/env node\nprocess.stdout.write(require("fs").readFileSync(__dirname + "/marked"))\n')
  chmodSync(command, 0o755)
  const old = 'First left pin.\nNext left pin.\nFixed text.'
  const current = 'First gold ring and blue tab.\nNext blue tab.\nFixed text.'
  const mark = (side, value) => `\\DIF${side}begin \\DIF${side}{${value}}\\DIF${side}end `
  // The deleted wrapper lost a space. Both the short and long markers also
  // occur inside other changed phrases. The final line never changed.
  const marked = 'First ' + mark('del', 'leftpin') + mark('add', 'gold ring and blue tab') + '.\nNext ' +
    mark('del', 'left pin') + mark('add', 'blue tab') + '.\nFixed text.'
  const compare = output => {
    writeFileSync(join(bin, 'marked'), output)
    return compareRenderSources({}, old, current)
  }
  assert.deepEqual(await compare(marked), {
    deletedSpans: [{ lineNum: 1, colStart: 6, colEnd: 14 }, { lineNum: 2, colStart: 5, colEnd: 13 }],
    addedSpans: [{ lineNum: 1, colStart: 6, colEnd: 28 }, { lineNum: 2, colStart: 5, colEnd: 13 }],
  })
  for (const [reason, output] of [
    ['wrong deletion', marked.replace('leftpin', 'leftpeg')],
    ['wrong addition', marked.replace('gold ring', 'gold link')],
    ['missing trailing context', marked.replace('Fixed text.', '')],
    ['different unmarked word boundary', marked.replace('Fixed text.', 'Fixedtext.')],
    ['mismatched block', marked.replace('\\DIFdelend', '\\DIFaddend')],
    ['unchanged source marked', marked.replace('Fixed text.', mark('del', 'Fixed') + mark('add', 'Fixed') + 'text.')],
  ]) {
    await assert.rejects(compare(output), err => err.coverage && /Exact source mapping incomplete/.test(err.message), reason)
  }
})

test('math-only edits map on both sides and identical unchanged formulas stay clear', async t => {
  try { execFileSync('latexdiff', ['--version'], { stdio: 'ignore' }) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    t.skip('requires latexdiff')
    return
  }
  const before = 'Unchanged $x^2$ and $x^3$.\nHere $x^2$ ends.'
  const after = 'Unchanged $x^2$ and $x^3$.\nHere $x^3$ ends.'
  const span = { lineNum: 2, colStart: 5, colEnd: 10 }
  assert.deepEqual(await _latexdiffFullFiles(before, after, true), {
    addedSpans: [span], deletedSpans: [span],
  })
})

test('whole-document comparison reuses exact source bytes only within one render and retries failures', async () => {
  const render = {}
  let calls = 0
  const compare = async () => {
    calls++
    return { addedSpans: [], deletedSpans: [] }
  }
  await Promise.all([1, 2].map(() => compareRenderSources(render, 'old', 'recent', compare)))
  await compareRenderSources(render, 'old', 'recent', compare)
  assert.equal(calls, 1)
  await compareRenderSources(render, 'old', 'changed', compare)
  await compareRenderSources({}, 'old', 'recent', compare)
  assert.equal(calls, 3)
  await assert.rejects(compareRenderSources(render, 'older', 'recent', async () => { throw new Error('failed') }))
  await compareRenderSources(render, 'older', 'recent', compare)
  assert.equal(calls, 4)
})
