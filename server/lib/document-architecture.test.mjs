import assert from 'node:assert/strict'
import test from 'node:test'
import { buildAdapterFor, registeredBuildAdapters } from './build-adapter-registry.mjs'
import { buildDocument } from './build-document.mjs'
import { rootsOutsideBuild } from '../../shared/document-roots.mjs'

test('the build adapter comes from the declared roots, never a project format', () => {
  const rooted = (...roots) => ({ documentRoots: roots.map(([path, format]) => ({ path, format })) })
  assert.equal(buildAdapterFor(rooted(['paper.pdf', 'pdf'])).id, 'native-pdf')
  assert.equal(buildAdapterFor(rooted(['main.tex', 'svg'])).id, 'latex')
  // A stale project format does not route the build.
  assert.equal(buildAdapterFor({ format: 'qmd', ...rooted(['main.tex', 'svg']) }).id, 'latex')
  // One root format owns the build while it writes one manifest per project.
  assert.equal(buildAdapterFor(rooted(['main.tex', 'svg'], ['notes.md', 'markdown'])).id, 'latex')
  assert.equal(buildAdapterFor(rooted(['deck.qmd', 'qmd'], ['paper.tex', 'svg'])).id, 'quarto')
  assert.equal(buildAdapterFor(rooted(['main.tex', 'svg'], ['scan.pdf', 'pdf'])).id, 'latex')
  assert.equal(buildAdapterFor(rooted(['notes.md', 'markdown'])).id, 'markdown')
  // Beamer is a TeX root's own source, passed in; a record's stale axes route nothing.
  assert.equal(buildAdapterFor(rooted(['talk.tex', 'svg']), { slides: true }).id, 'latex-slides')
  assert.equal(buildAdapterFor({ ...rooted(['talk.tex', 'svg']), documentFormat: 'slides' }).id, 'latex')
  assert.equal(buildAdapterFor(rooted(['deck.qmd', 'qmd']), { slides: true }).id, 'quarto')
  assert.throws(() => buildAdapterFor({ name: 'empty', documentRoots: [] }), /declares no document root/)
  assert.ok(registeredBuildAdapters().some(adapter => adapter.renderer === 'latex'))
})

test('a root of a second built format is named as outside the build', () => {
  const project = { documentRoots: [
    { path: 'deck.qmd', format: 'qmd' }, { path: 'site/index.html', format: 'html' }, { path: 'notes.md', format: 'markdown' },
  ] }
  assert.deepEqual(rootsOutsideBuild(project), [{ path: 'site/index.html', format: 'html' }])
  // A PDF beside another owner is served as its own page (pdf-root-page.mjs).
  assert.deepEqual(rootsOutsideBuild({ documentRoots: [{ path: 'main.tex', format: 'svg' }, { path: 'scan.pdf', format: 'pdf' }] }), [])
  assert.deepEqual(rootsOutsideBuild({ documentRoots: [{ path: 'deck.qmd', format: 'qmd' }, { path: 'paper.tex', format: 'svg' }] }), [])
})

test('one BuildResult completion boundary versions then publishes every adapter', async () => {
  const calls = []
  const manifest = { version: 1, kind: 'tlda-document', pages: [] }
  const adapter = { id: 'proof', build: async () => { calls.push('build'); return { manifest } } }
  await buildDocument({}, { name: 'proof', reporter: {} }, {
    adapter,
    versioner: async () => calls.push('version'),
    finalizer: async (_name, result) => { calls.push('finalize'); assert.equal(result.recordLastBuildSuccess, true) },
    completer: () => calls.push('complete'),
    rootWriter: () => calls.push('roots'),
  })
  assert.deepEqual(calls, ['build', 'version', 'roots', 'finalize', 'complete'])
})
