import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'

import historyRoutes, { _latexdiffFullFiles, normalizeLatexdiffPair, runLatexdiffFiles } from '../server/routes/history.mjs'
import { stripHyperrefNewlabels } from '../server/lib/ensure.mjs'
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
  writeFileSync(latexdiffBin, '#!/bin/sh\nprintf "\\\\DIFdel{Old}\\\\DIFadd{New}\\n"\n')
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

  // Also verify carryLiveRenderMapsIntoStagedSource during a ['source']-only publishBuildInstance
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
})
