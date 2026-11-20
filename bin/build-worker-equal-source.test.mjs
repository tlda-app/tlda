import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ordinarySourceRelevance, renderRelevance } from './build-worker.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from '../server/lib/project-store.mjs'
import { retainArtifact } from '../server/lib/build-artifacts.mjs'
import { resolveScopeHeads } from '../server/lib/source-lifecycle.mjs'

// This checks the real worker's relevance decision using committed Git trees.
// It does not render a substitute page or claim app-surface acceptance.
test('equal build inputs skip rendering; an included-file edit still renders', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-equal-built-source-'))
  t.after(async () => { await closeProjectStore(); rmSync(dir, { recursive: true, force: true }) })
  await initProjectStore(dir)
  createProject({ name: 'paper', mainFile: 'main.qmd', format: 'qmd' })
  const lifecycle = await sourceLifecycleStore('paper')
  const git = await lifecycle.gitRepository()
  const files = [
    { path: 'main.qmd', content: '{{< include included.qmd >}}\n' },
    { path: 'included.qmd', content: 'Original included text.\n' },
  ]
  const fullFiles = [...files, { path: '_quarto.yml', content: 'format: html\n' }]
  const firstFull = await git.acceptRevision({ project: 'paper', files: fullFiles })
  const first = await git.acceptRevision({ project: 'paper', parent: firstFull, files,
    message: `source revision\n\nTlda-Build-Tree: ${firstFull}` })
  lifecycle.recordRevisionAdmission('paper', first, 1)
  lifecycle.recordRevisionPhase('paper', first, 'build', 'built', { ok: true })
  const output = join(dir, 'retained-bytes')
  mkdirSync(output)
  writeFileSync(join(output, 'opaque-output'), 'compiler-owned bytes')
  const retained = await retainArtifact({ project: 'paper', root: 'main.qmd', fromDir: output, sourceRevision: first })

  // Different commit identities with identical complete build trees.
  const full = await git.acceptRevision({ project: 'paper', parent: first,
    files: fullFiles, message: 'same build inputs, different commit' })
  const same = await git.acceptRevision({ project: 'paper', parent: first, files,
    message: `source revision\n\nTlda-Build-Tree: ${full}` })
  lifecycle.recordRevisionAdmission('paper', same, 2)
  const message = { name: 'paper', sourceRevision: same, buildTree: full, acceptSeq: 2, branch: 'main' }
  const relevance = await renderRelevance(message, lifecycle)
  assert.equal(relevance.skip, true)
  assert.equal(relevance.reason, 'unchanged since the successful build')
  assert.deepEqual(relevance.scopeChangedFiles, [])
  assert.equal((await renderRelevance({ ...message, kind: 'rebuild' }, lifecycle)).skip, false)

  // A server-side journal is unavailable to a remote worker. Its wire verdict
  // must preserve the same decision; an old server lacking it must not skip.
  const scopeHeads = resolveScopeHeads(null, lifecycle.listRevisionLifecycles('paper'), same, 2)
  const remote = { gitRepository: async () => git, listRevisionLifecycles: () => [] }
  assert.equal((await renderRelevance({ ...message, scopeHeads }, remote)).skip, true)
  const { successfulBuildHead: _success, ...oldHeads } = scopeHeads
  assert.equal((await renderRelevance({ ...message, scopeHeads: oldHeads }, remote)).skip, false)
  assert.equal((await renderRelevance({ ...message, buildTree: null }, lifecycle)).skip, false)

  const changed = await git.acceptRevision({ project: 'paper', parent: same,
    files: [files[0], { ...files[1], content: 'Changed included text.\n' }] })
  lifecycle.recordRevisionAdmission('paper', changed, 3)
  const changedMessage = { ...message, sourceRevision: changed, buildTree: changed, acceptSeq: 3 }
  const includedChange = await renderRelevance(changedMessage, lifecycle)
  const acceptedSource = join(dir, 'accepted-source')
  mkdirSync(acceptedSource)
  for (const file of files) writeFileSync(join(acceptedSource, file.path), await git.readRevisionFile(changed, file.path))
  ordinarySourceRelevance(changedMessage, includedChange, acceptedSource)
  assert.equal(includedChange.skip, false)
  const unrelated = { ...includedChange, scopeChangedFiles: ['notes.md'] }
  ordinarySourceRelevance(changedMessage, unrelated, acceptedSource)
  assert.equal(unrelated.skip, true, 'a document no root includes remains source-only')
  lifecycle.recordRevisionPhase('paper', changed, 'build', 'build_failed', { ok: false })
  const retry = await git.acceptRevision({ project: 'paper', parent: changed,
    files: [files[0], { ...files[1], content: 'Changed included text.\n' }], message: 'retry same failed source' })
  lifecycle.recordRevisionAdmission('paper', retry, 4)
  assert.equal((await renderRelevance({ ...message, sourceRevision: retry, acceptSeq: 4 }, lifecycle)).skip, false)

  // Missing retained bytes still take the existing cache-miss render path.
  rmSync(retained.dir, { recursive: true, force: true })
  assert.equal((await renderRelevance(message, lifecycle)).skip, false)
})

test('partial or failed rendering cannot be certified by a later source-only publication', () => {
  const rows = [{ sourceRevision: 'built', acceptSeq: 1, build: { state: 'built', result: { ok: true } } }]
  assert.equal(resolveScopeHeads(null, rows, 'next', 2).successfulBuildHead, 'built')
  assert.equal(resolveScopeHeads(null, [...rows,
    { sourceRevision: 'source-only', acceptSeq: 2, build: { state: 'not_required' } },
  ], 'next', 3).successfulBuildHead, 'built')
  for (const state of ['partial', 'build_failed']) {
    const failed = [...rows,
      { sourceRevision: 'failed', acceptSeq: 2, build: { state, result: { ok: false } } },
      { sourceRevision: 'source-only', acceptSeq: 3, build: { state: 'not_required', result: { ok: true } } },
    ]
    assert.equal(resolveScopeHeads(null, failed, 'next', 4).successfulBuildHead, null)
  }
  assert.equal(resolveScopeHeads(null, [], 'first', 1).successfulBuildHead, null)
})

test('item-worktree build-tree-only edits must render despite an identical source closure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-item-build-inputs-'))
  t.after(async () => { await closeProjectStore(); rmSync(dir, { recursive: true, force: true }) })
  await initProjectStore(dir)
  createProject({ name: 'paper', mainFile: 'main.qmd', format: 'qmd' })
  const lifecycle = await sourceLifecycleStore('paper')
  const git = await lifecycle.gitRepository()
  const files = [{ path: 'main.qmd', content: 'A document.\n' }]
  const buildFiles = [...files, { path: '_quarto.yml', content: 'format: html\n' }]
  const firstFull = await git.acceptRevision({ project: 'paper', files: buildFiles })
  const first = await git.acceptRevision({ project: 'paper', parent: firstFull, files,
    message: `source revision\n\nTlda-Build-Tree: ${firstFull}` })
  lifecycle.recordRevisionAdmission('paper', first, 1)
  lifecycle.recordRevisionPhase('paper', first, 'build', 'built', { ok: true })
  const output = join(dir, 'retained-bytes')
  mkdirSync(output)
  writeFileSync(join(output, 'opaque-output'), 'compiler-owned bytes')
  await retainArtifact({ project: 'paper', root: 'main.qmd', fromDir: output, sourceRevision: first })
  const acceptedSource = join(dir, 'accepted-source')
  mkdirSync(acceptedSource)
  writeFileSync(join(acceptedSource, 'main.qmd'), files[0].content)

  for (const path of ['_quarto.yml', '_extensions/filter/filter.lua', 'shared/helper.R', 'notes.md', 'theme.scss', 'styles.css']) {
    await t.test(path, async () => {
      const changedFull = await git.acceptRevision({ project: 'paper', parent: firstFull,
        files: [...buildFiles.filter(file => file.path !== path), { path, content: 'changed build input\n' }] })
      const revision = await git.acceptRevision({ project: 'paper', parent: first, files,
        message: `source revision\n\nTlda-Build-Tree: ${changedFull}` })
      lifecycle.recordRevisionAdmission('paper', revision, 2)
      const message = { name: 'paper', sourceRevision: revision, buildTree: changedFull, acceptSeq: 2, branch: 'main' }
      const relevance = await renderRelevance(message, lifecycle)
      assert.deepEqual(relevance.scopeChangedFiles, [])
      ordinarySourceRelevance(message, relevance, acceptedSource)
      assert.equal(relevance.skip, false, `${path} changed in the build tree and must not be called unchanged`)
    })
  }
})
