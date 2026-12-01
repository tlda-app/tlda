import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'tlda-other-documents-'))
const { initProjectStore, closeProjectStore, outputDir } = await import('./project-store.mjs')
await initProjectStore(join(root, 'projects'))
test.after(async () => { await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
const { buildOtherDocuments, otherDocumentsRead, stashOtherDocumentOutputs } = await import('./other-documents.mjs')
const { otherTexRootPaths } = await import('./document-columns.mjs')

const deckProject = extra => ({
  format: 'qmd', mainFile: 'deck.qmd',
  documentRoots: [{ path: 'deck.qmd', format: 'qmd' }, { path: 'notes/wire.md', format: 'markdown' }, { path: 'notes/paper.tex', format: 'svg' }],
  ...extra,
})
const built = [{ texBase: 'paper', mainFile: 'notes/paper.tex', pages: 2 }]

// Writes what a TeX compile writes, and records that it ran.
function fakeCompile(calls, { fail = null } = {}) {
  return async (name, { roots }) => {
    calls.push(roots)
    if (fail) throw new Error(fail)
    const out = outputDir(name)
    writeFileSync(join(out, 'paper.dvi'), 'new dvi')
    writeFileSync(join(out, 'paper-relevant-files.json'), JSON.stringify({ files: ['notes/paper.tex', 'notes/macros.tex'] }))
    return built
  }
}

// What the previous build published, then what the record format's adapter
// does to the output (a Quarto link recreates it).
function previousBuild(name) {
  const out = outputDir(name)
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'paper.dvi'), 'old dvi')
  writeFileSync(join(out, 'paper-relevant-files.json'), JSON.stringify({ files: ['notes/paper.tex', 'notes/macros.tex'] }))
}
function adapterClearsOutput(name) {
  const out = outputDir(name)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'deck.html'), 'deck')
}

test('TeX roots are documents of their own only when the record format is not LaTeX', () => {
  assert.deepEqual(otherTexRootPaths(deckProject()), ['notes/paper.tex'])
  assert.deepEqual(otherTexRootPaths({ format: 'svg', mainFile: 'main.tex', documentRoots: [{ path: 'main.tex', format: 'svg' }, { path: 'appendix.tex', format: 'svg' }] }), [])
  assert.deepEqual(otherTexRootPaths({ format: 'qmd', mainFile: 'deck.qmd' }), [])
})

test('a single-format project sets nothing aside and builds nothing else', () => {
  assert.equal(stashOtherDocumentOutputs('single', { format: 'qmd', mainFile: 'deck.qmd' }), null)
})

test('a change the TeX document does not read carries its previous build forward', async () => {
  const name = 'carry'
  previousBuild(name)
  const project = deckProject({ otherTexTargets: built })
  const stash = stashOtherDocumentOutputs(name, project)
  adapterClearsOutput(name)
  const calls = []
  const result = await buildOtherDocuments(name, stash, { ok: true, manifest: {} }, { changedFiles: ['deck.qmd'], acceptSeq: 7, log: () => {}, compile: fakeCompile(calls) })
  assert.deepEqual(calls, [])
  assert.equal(result.ok, true)
  assert.deepEqual(result.otherTexTargets, built)
  assert.equal(readFileSync(join(outputDir(name), 'paper.dvi'), 'utf8'), 'old dvi')
  assert.equal(readFileSync(join(outputDir(name), 'build.stamp'), 'utf8'), '7')
})

test('a change to a file the TeX document reads recompiles it', async () => {
  const name = 'recompile'
  previousBuild(name)
  const stash = stashOtherDocumentOutputs(name, deckProject({ otherTexTargets: built }))
  adapterClearsOutput(name)
  const calls = []
  const result = await buildOtherDocuments(name, stash, { ok: true, manifest: {} }, { changedFiles: ['notes/macros.tex'], acceptSeq: 8, log: () => {}, compile: fakeCompile(calls) })
  assert.deepEqual(calls, [['notes/paper.tex']])
  assert.equal(readFileSync(join(outputDir(name), 'paper.dvi'), 'utf8'), 'new dvi')
  assert.deepEqual(result.otherTexTargets, built)
})

test('an unknown change set, or a root never built, compiles', async () => {
  const name = 'first'
  const calls = []
  const stash = stashOtherDocumentOutputs(name, deckProject())
  await buildOtherDocuments(name, stash, { ok: true, manifest: {} }, { changedFiles: null, log: () => {}, compile: fakeCompile(calls) })
  assert.deepEqual(calls, [['notes/paper.tex']])
})

test('a failing TeX document makes the build partial and keeps its previous build served', async () => {
  const name = 'failing'
  previousBuild(name)
  const stash = stashOtherDocumentOutputs(name, deckProject({ otherTexTargets: built }))
  adapterClearsOutput(name)
  const result = await buildOtherDocuments(name, stash, { ok: true, manifest: {} }, {
    changedFiles: ['notes/paper.tex'], log: () => {}, compile: fakeCompile([], { fail: 'LaTeX produced 1 error(s)' }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.buildStatus, 'partial')
  assert.match(result.error, /notes\/paper\.tex: LaTeX produced 1 error/)
  assert.deepEqual(result.otherTexTargets, built)
  assert.equal(readFileSync(join(outputDir(name), 'paper.dvi'), 'utf8'), 'old dvi')
  assert.ok(existsSync(join(outputDir(name), 'deck.html')), 'the deck stays published')
})

test('a failing deck stays failed when the TeX document builds', async () => {
  const name = 'deck-failed'
  const stash = stashOtherDocumentOutputs(name, deckProject())
  const result = await buildOtherDocuments(name, stash, { ok: false, buildStatus: 'failed', error: 'deck.qmd: render failed', manifest: {} }, {
    changedFiles: null, log: () => {}, compile: fakeCompile([]),
  })
  assert.equal(result.ok, false)
  assert.equal(result.buildStatus, 'failed')
})

test('a project build its own roots would skip still runs for a change the TeX document reads', () => {
  const name = 'relevance'
  previousBuild(name)
  const project = deckProject({ otherTexTargets: built })
  assert.equal(otherDocumentsRead(project, ['notes/macros.tex'], outputDir(name)), true)
  assert.equal(otherDocumentsRead(project, ['notes/paper.tex'], outputDir(name)), true)
  assert.equal(otherDocumentsRead(project, ['notes/unrelated.md'], outputDir(name)), false)
  assert.equal(otherDocumentsRead(deckProject(), ['notes/unrelated.md'], outputDir(name)), true, 'a TeX root never built reads as yes')
})
