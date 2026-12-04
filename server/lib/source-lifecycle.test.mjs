import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSourceLifecycleStore, projectRevisionStatus } from './source-lifecycle.mjs'

// A revision's lifecycle is a journal on disk: what the queue admitted and what
// each phase recorded must survive the process, or a restart forgets which
// revision is building and which finished. The request-id operation journal and
// the replica control plane this test once also covered were deleted with the
// parallel server source authority (ef85eceb7, 2026-08-20).
test('a revision lifecycle survives store reconstruction', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-lifecycle-'))
  try {
    const first = createSourceLifecycleStore({ root, project: 'paper', context: { referencedRoots: ['main.tex'] } })
    first.recordRevisionAdmission('paper', 'sha256:revision', 1)
    assert.equal(first.listRevisionLifecycles('paper')[0].build.state, 'pending')
    first.recordRevisionPhase('paper', 'sha256:revision', 'build', 'built', { artifact: 'output' })
    first.recordRevisionPhase('paper', 'sha256:revision', 'version', 'versioned', { shadowVersion: 'abc' })

    const restarted = createSourceLifecycleStore({ root, project: 'paper', context: { referencedRoots: ['main.tex'] } })
    const [row] = restarted.listRevisionLifecycles('paper')
    assert.equal(row.sourceRevision, 'sha256:revision')
    assert.equal(row.acceptSeq, 1)
    assert.equal(row.build.state, 'built')
    assert.deepEqual(row.build.result, { artifact: 'output' })
    assert.equal(row.version.state, 'versioned')
    assert.equal(projectRevisionStatus(restarted.listRevisionLifecycles('paper')).status, 'success')

    // A store over a different root holds none of it.
    const elsewhere = mkdtempSync(join(tmpdir(), 'tlda-source-lifecycle-other-'))
    try {
      assert.deepEqual(createSourceLifecycleStore({ root: elsewhere, project: 'paper', context: { referencedRoots: ['main.tex'] } }).listRevisionLifecycles('paper'), [])
    } finally { rmSync(elsewhere, { recursive: true, force: true }) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// A build whose queue drained with failed units is neither success nor error:
// it published what rendered and left the rest standing. The served
// buildStatus overlays this, so an unmapped state would read success — the
// fallthrough below — which is how a fully-stubbed book reported green.
test('a partial build phase reads partial, never success', () => {
  const journal = [{
    sourceRevision: 'rev', acceptSeq: 1,
    build: { state: 'partial', result: { ok: false, failedUnits: ['chapters/one.qmd'] } },
  }]
  assert.equal(projectRevisionStatus(journal).status, 'partial')
  assert.equal(projectRevisionStatus([]).status, 'unknown')
})

test('a new submission of the same revision replaces terminal attempt state, not revision metadata', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-retry-lifecycle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = createSourceLifecycleStore({ root, project: 'paper' })
  store.recordRevisionAdmission('paper', 'revision', 1, { actor: 'writer' })
  store.recordRevisionLiveRoots('paper', 'revision', ['main.tex'])
  store.recordRevisionPhase('paper', 'revision', 'build', 'built')
  store.recordRevisionPhase('paper', 'revision', 'version', 'version_failed', { reason: 'old failure' })
  store.recordRevisionAdmission('paper', 'revision', 1)
  assert.equal(projectRevisionStatus(store.listRevisionLifecycles()).status, 'error', 'duplicate admission is not a retry')
  store.recordRevisionAdmission('paper', 'revision', 2)
  const [row] = store.listRevisionLifecycles()
  assert.equal(projectRevisionStatus([row]).status, 'building')
  assert.equal(row.acceptSeq, 2)
  assert.equal(row.version, undefined)
  assert.equal(row.actor, 'writer')
  assert.deepEqual(row.liveRoots, ['main.tex'])
  store.recordRevisionPhase('paper', 'revision', 'build', 'built')
  store.recordRevisionAdmission('paper', 'revision', 1)
  assert.equal(projectRevisionStatus(store.listRevisionLifecycles()).status, 'success', 'old or duplicate callbacks must not reset the new attempt')
})
