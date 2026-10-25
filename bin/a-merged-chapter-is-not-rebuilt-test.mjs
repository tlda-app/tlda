#!/usr/bin/env node
//
// **A chapter already compiled on one branch was invisible to a branch that
// received it by merge, so every merge meant a recompile.**
//
// Measured before this existed: a root built on `chapter-a`, then looked up from
// `main`, returned null. The source state was identical and the artifact was on
// disk; artifact identity includes the producing branch, so the store is
// partitioned by branch and nothing bridged the partitions.
//
// That breaks the requirement directly. Skip: *"When source history moves
// through merges, the corresponding already-built artifacts should remain
// available to the receiving branch/workspace. This does not necessarily mean
// copying artifact bytes during a merge; artifacts can live in a shared parallel
// artifact store, with the project state retaining enough identity/provenance to
// recover the correct artifact."* And the property in one line: *"If a merged
// source state already has a compiled artifact, receiving that source state does
// not require recompiling it."*
//
// It breaks the workflow he described, which is the whole point of the design:
// *"merge chapter-1 -> main; merge main -> chapter-2"*. A 43-root book where
// every merge recompiles the merged chapter is the thing the model exists to
// avoid.
//
// **The transfer moves a REFERENCE, not bytes**, which is what he asked for --
// so `referencedArtifactSharesTheOriginalBytes` asserts both branches resolve to
// the same directory rather than to equal content. Two copies would pass a
// content check and silently double the store.
//
// **Two other designs for this gap are wrong and are not what this tests.**
// Re-keying the store on source revision: a git merge creates a NEW revision, so
// the merged state's sha differs from the one that built it and the lookup misses
// for the same reason the branch does. Addressing by the root's own content: needs
// a hash that does not exist, and an answer to whether a root's identity includes
// its non-shared includes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { retainArtifact, readArtifact, referenceArtifactOnBranch, listArtifacts } from '../server/lib/build-artifacts.mjs'

const render = text => {
  const dir = mkdtempSync(join(tmpdir(), 'render-'))
  writeFileSync(join(dir, 'page.html'), text)
  return dir
}

test('a chapter merged from another branch is available without recompiling', async () => {
  const storeRoot = mkdtempSync(join(tmpdir(), 'merge-store-'))
  const project = 'book'
  const root = 'chapters/chapter-sampling.qmd'
  try {
    const built = await retainArtifact({
      project, root, branch: 'chapter-sampling', storeRoot,
      fromDir: render('compiled on chapter-sampling'), sourceRevision: 'rev-1',
    })

    // THE FAILING MEASUREMENT, kept as the regression it is.
    assert.equal(readArtifact(project, root, 'main', { storeRoot }), null,
      'before the transfer the receiving branch cannot see it')

    await referenceArtifactOnBranch({ project, root, fromBranch: 'chapter-sampling', toBranch: 'main', storeRoot })

    const onMain = readArtifact(project, root, 'main', { storeRoot })
    assert.ok(onMain, 'after the transfer the receiving branch resolves the artifact')
    assert.equal(onMain.buildId, built.buildId, 'and it is the same build, not a new one')
    assert.equal(readFileSync(join(onMain.output, 'page.html'), 'utf8'), 'compiled on chapter-sampling')

    // A REFERENCE, NOT A COPY. Same directory, so there is one copy of the bytes.
    assert.equal(onMain.dir, built.dir, 'the bytes are the original artifact\'s, not a duplicate')
    assert.equal(onMain.heldOn, 'chapter-sampling', 'and the lookup reports where they are held')

    assert.equal(onMain.provenance.sourceRevision, 'rev-1', 'provenance survives the transfer')
    assert.equal(readArtifact(project, root, 'chapter-sampling', { storeRoot }).buildId, built.buildId,
      'the source branch keeps its own selection')
    assert.ok(listArtifacts(project, 'main', storeRoot).some(entry => entry.root === root),
      'the linker\'s listing includes a referenced root, so the book assembles it')
  } finally {
    rmSync(storeRoot, { recursive: true, force: true })
  }
})

test('a later build on the receiving branch supersedes the reference', async () => {
  const storeRoot = mkdtempSync(join(tmpdir(), 'merge-store-'))
  const project = 'book'
  const root = 'chapters/chapter-sampling.qmd'
  try {
    await retainArtifact({ project, root, branch: 'chapter-sampling', storeRoot, fromDir: render('from the branch'), sourceRevision: 'rev-1' })
    await referenceArtifactOnBranch({ project, root, fromBranch: 'chapter-sampling', toBranch: 'main', storeRoot })
    // Editing the chapter ON main must take over. A reference that outlived the
    // receiving branch's own build would serve stale bytes for the active root,
    // which is the one thing the authoring invariant forbids: *"TLDA should never
    // silently continue displaying an old artifact for the active root after its
    // source has changed."*
    const own = await retainArtifact({ project, root, branch: 'main', storeRoot, fromDir: render('rebuilt on main'), sourceRevision: 'rev-2' })
    const after = readArtifact(project, root, 'main', { storeRoot })
    assert.equal(after.buildId, own.buildId)
    assert.equal(after.heldOn, 'main', 'the reference is gone, not merely shadowed')
    assert.equal(readFileSync(join(after.output, 'page.html'), 'utf8'), 'rebuilt on main')
  } finally {
    rmSync(storeRoot, { recursive: true, force: true })
  }
})

test('a transfer that cannot be satisfied refuses instead of pointing nowhere', async () => {
  const storeRoot = mkdtempSync(join(tmpdir(), 'merge-store-'))
  const project = 'book'
  try {
    // A selection naming a build that was never retained would turn a merge into
    // a 404 at link time, far from the operation that caused it.
    await assert.rejects(
      () => referenceArtifactOnBranch({ project, root: 'chapters/never-built.qmd', fromBranch: 'chapter-a', toBranch: 'main', storeRoot }),
      /nothing retained on chapter-a/,
    )
    await retainArtifact({ project, root: 'chapters/a.qmd', branch: 'main', storeRoot, fromDir: render('on main'), sourceRevision: 'rev-1' })
    await assert.rejects(
      () => referenceArtifactOnBranch({ project, root: 'chapters/a.qmd', fromBranch: 'main', toBranch: 'main', storeRoot }),
      /cannot reference main from itself/,
    )
  } finally {
    rmSync(storeRoot, { recursive: true, force: true })
  }
})
