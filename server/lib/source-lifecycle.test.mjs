import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSourceLifecycleStore, projectRevisionStatus } from './source-lifecycle.mjs'

function payload(overrides = {}) {
  return {
    project: 'paper',
    requestId: '792b4a90-75f7-4b82-b94e-729fb20d0061',
    expectedRevision: null,
    sourceManifest: ['main.tex'],
    files: [{ path: 'main.tex', content: 'first' }],
    dependencyPins: [],
    editedBy: 'editor',
    ...overrides,
  }
}

test('source operation fate survives store reconstruction and exact replay', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-operation-'))
  try {
    const first = createSourceLifecycleStore({ root, context: { referencedRoots: ['main.tex'] } })
    const prepared = first.prepareOperation(payload())
    assert.equal(prepared.operation.state, 'prepared')
    const terminal = first.finishOperation(payload().project, payload().requestId, 'accepted', {
      ok: true,
      requestId: payload().requestId,
      sourceRevision: 'sha256:revision',
      acceptSeq: 1,
      disposition: 'accepted',
    }, { acceptSeq: 1, previousRevision: null, acceptedRevision: 'sha256:revision' })
    assert.equal(terminal.state, 'accepted')
    assert.equal(first.readRevisionLifecycle(payload().project, 'sha256:revision').build.state, 'pending')
    first.recordRevisionPhase(payload().project, 'sha256:revision', 'build', 'built', { artifact: 'output' })
    assert.equal(first.readRevisionLifecycle(payload().project, 'sha256:revision').build.state, 'built')
    first.recordReplicaTargets(payload().project, 'sha256:revision', [
      { bindingId: 'binding-b', daemonKey: 'daemon-b' },
      { bindingId: 'binding-a', daemonKey: 'daemon-a' },
    ], { project: payload().project, sourceRevision: 'sha256:revision' })
    assert.equal(first.readRevisionLifecycle(payload().project, 'sha256:revision').replicas['binding-a'].state, 'pending')
    first.recordReplicaResult(payload().project, 'sha256:revision', 'binding-a', 'materialized', { readback: 'sha256:revision' })
    assert.equal(first.readRevisionLifecycle(payload().project, 'sha256:revision').replicas['binding-a'].state, 'materialized')
    assert.deepEqual(first.listRevisionLifecycles(payload().project).map(row => row.sourceRevision), ['sha256:revision'])

    const restarted = createSourceLifecycleStore({ root, context: { referencedRoots: ['main.tex'] } })
    const replay = restarted.prepareOperation(payload())
    assert.equal(replay.replay, true)
    assert.deepEqual(replay.result, terminal.terminalResult)
    assert.equal(restarted.readOperationByRequestId(payload().project, payload().requestId).acceptSeq, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('request id reuse with a different payload preserves the original fate', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-operation-reuse-'))
  try {
    const store = createSourceLifecycleStore({ root, context: { referencedRoots: ['main.tex'] } })
    store.prepareOperation(payload())
    store.finishOperation(payload().project, payload().requestId, 'rejected', { ok: false, status: 'stale-base' })
    const original = store.readOperationByRequestId(payload().project, payload().requestId)

    const reuse = store.prepareOperation(payload({ files: [{ path: 'main.tex', content: 'different' }] }))
    assert.equal(reuse.invalidReuse, true)
    assert.equal(reuse.result.status, 'invalid-request-id-reuse')
    assert.deepEqual(store.readOperationByRequestId(payload().project, payload().requestId), original)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('delivery id is an immutable direct index into the canonical request fate', () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-operation-delivery-'))
  try {
    const store = createSourceLifecycleStore({ root, context: { referencedRoots: ['main.tex'] } })
    const input = payload({ deliveryId: 'delivery-1' })
    store.prepareOperation(input)
    const terminal = store.finishOperation(input.project, input.requestId, 'accepted', {
      ok: true,
      requestId: input.requestId,
      sourceRevision: 'sha256:revision',
    }, { orderedEffects: [{ type: 'accepted-source-mutation', sequence: 1 }] })
    assert.deepEqual(store.readOperationByDeliveryId(input.project, input.deliveryId), terminal)
    assert.deepEqual(store.readOperationByRequestId(input.project, input.requestId), terminal)

    const reused = store.prepareOperation(payload({
      requestId: 'different-request',
      deliveryId: input.deliveryId,
    }))
    assert.equal(reused.invalidReuse, true)
    assert.equal(reused.result.status, 'invalid-delivery-id-reuse')
    assert.deepEqual(store.readOperationByDeliveryId(input.project, input.deliveryId), terminal)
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
