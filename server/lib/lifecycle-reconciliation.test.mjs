import assert from 'node:assert/strict'
import test from 'node:test'

import { phaseForTerminalRow, planLifecycleReconciliation, summarizeReconciliation } from './lifecycle-reconciliation.mjs'

const RESET_AT = '2026-10-31T09:42:17.265Z'
const OLDER_AT = '2026-09-24T04:41:37.345Z'

const stranded = (revision, updatedAt = RESET_AT) => ({
  project: 'paper',
  sourceRevision: revision,
  acceptSeq: 900,
  build: { state: 'pending', result: null, updatedAt },
  updatedAt,
})

const row = (id, state, terminal_reason = null) => ({ id, state, terminal_reason })

function plan(lifecycles, rows, running = []) {
  return planLifecycleReconciliation('paper', lifecycles, {
    queueRowFor: revision => rows[revision] ?? null,
    isRunning: revision => running.includes(revision),
  })
}

test('each terminal row state maps to the phase the live disposition path writes', () => {
  assert.equal(phaseForTerminalRow(row(1, 'complete')).state, 'built')
  assert.equal(phaseForTerminalRow(row(1, 'failed')).state, 'build_failed')
  assert.equal(phaseForTerminalRow(row(1, 'killed', 'superseded')).state, 'superseded')
  assert.equal(phaseForTerminalRow(row(1, 'killed', 'needs-rebase')).state, 'superseded')
  assert.equal(phaseForTerminalRow(row(1, 'killed', 'cancelled')).state, 'cancelled')
  assert.equal(phaseForTerminalRow(row(1, 'pending')), null, 'a live row implies no terminal phase')
})

// The honest limit, asserted so it cannot be quietly dropped: the worker writes
// `built` or `not_required` on success and the queue row records `complete` for
// both, so `built` is an inference and has to say so.
test('a complete row is restored as built, flagged as inferred; the others are not', () => {
  assert.match(phaseForTerminalRow(row(1, 'complete')).inferred, /built nor not_required/)
  assert.equal(phaseForTerminalRow(row(1, 'failed')).inferred, null)
  assert.equal(phaseForTerminalRow(row(1, 'killed', 'superseded')).inferred, null)
  assert.equal(phaseForTerminalRow(row(1, 'killed', 'cancelled')).inferred, null)
  assert.match(phaseForTerminalRow(row(1, 'killed', 'build-time-budget')).inferred, /read as cancelled/)
})

test('a stranded revision is restored from its own queue row and nothing else is touched', () => {
  const { writes, skips } = plan(
    [stranded('r1'), stranded('r2'), stranded('r3')],
    { r1: row(11, 'complete'), r2: row(12, 'failed', 'latex died'), r3: row(13, 'killed', 'superseded') },
  )
  assert.deepEqual(writes.map(write => [write.revision, write.to]), [
    ['r1', 'built'], ['r2', 'build_failed'], ['r3', 'superseded'],
  ])
  assert.equal(skips.length, 0)
  assert.equal(writes[1].result.error, 'latex died', 'the queue row\'s reason is carried, not invented')
  for (const write of writes) {
    assert.equal(write.result.restoredFrom, 'build-queue-row')
    assert.equal(write.queueRowId, { r1: 11, r2: 12, r3: 13 }[write.revision])
  }
})

test('a settled journal entry is left alone', () => {
  const settled = {
    ...stranded('r1'),
    build: { state: 'built', result: { ok: true }, updatedAt: RESET_AT },
  }
  const { writes, skips } = plan([settled], { r1: row(11, 'complete') })
  assert.equal(writes.length, 0, 'a journal that agrees with its queue row is already right')
  assert.deepEqual(skips.map(skip => skip.skipped), ['already-settled'])
})

test('a live build is never touched, by its row or by its worker', () => {
  const { writes, skips } = plan(
    [stranded('r1'), stranded('r2')],
    { r1: row(11, 'pending'), r2: row(12, 'complete') },
    ['r2'],
  )
  assert.equal(writes.length, 0)
  assert.deepEqual(skips.map(skip => [skip.revision, skip.skipped]).sort(), [
    ['r1', 'queue-row-live'], ['r2', 'worker-running'],
  ])
})

test('a revision whose queue row is gone is reported, not guessed', () => {
  const { writes, skips } = plan([stranded('r1')], {})
  assert.equal(writes.length, 0, 'there is no recoverable terminal state, so nothing is written')
  assert.deepEqual(skips.map(skip => skip.skipped), ['no-queue-row'])
})

// The condition app-pm set: the two populations are reported separately, so the
// older group can be seen resolving to killed and failed rather than to
// something unexpected.
test('the plan separates the 31 October sweep from the older entries', () => {
  const { writes } = plan(
    [stranded('r1'), stranded('r2', OLDER_AT), stranded('r3', OLDER_AT)],
    { r1: row(11, 'complete'), r2: row(12, 'killed', 'superseded'), r3: row(13, 'failed') },
  )
  const summary = summarizeReconciliation({ writes, skips: [] })
  assert.equal(summary.writes, 3)
  assert.equal(summary.byPopulation.sweep.writes, 1)
  assert.deepEqual(summary.byPopulation.sweep.toState, { built: 1 })
  assert.equal(summary.byPopulation.older.writes, 2)
  assert.deepEqual(summary.byPopulation.older.toState, { superseded: 1, build_failed: 1 })
  assert.deepEqual(summary.byPopulation.older.fromQueueRowState, { killed: 1, failed: 1 })
  assert.equal(summary.byPopulation.older.inferred, 0, 'no inference is needed for the older population')
  assert.equal(summary.byPopulation.sweep.inferred, 1)
})

test('the summary counts what was skipped and why', () => {
  const { writes, skips } = plan(
    [stranded('r1'), stranded('r2'), stranded('r3')],
    { r1: row(11, 'complete'), r2: row(12, 'pending') },
  )
  const summary = summarizeReconciliation({ writes, skips })
  assert.equal(summary.writes, 1)
  assert.equal(summary.skipped, 2)
  assert.deepEqual(summary.skippedByReason, { 'queue-row-live': 1, 'no-queue-row': 1 })
  assert.equal(summary.inferred, 1)
})

// Only a project's latest revision can drive a display: the served
// `buildStatus` is `projectRevisionStatus`'s verdict over the highest
// `acceptSeq`, and the build-currency pill reads it. So an inferred `built`
// there is visible and the same write elsewhere is bookkeeping.
test('an inferred restoration on the latest revision is counted and named', () => {
  const older = { ...stranded('r1'), acceptSeq: 10 }
  const latest = { ...stranded('r2'), acceptSeq: 20 }
  const { writes } = plan([older, latest], { r1: row(11, 'complete'), r2: row(21, 'complete') })
  const summary = summarizeReconciliation({ writes, skips: [] })

  assert.equal(summary.inferred, 2, 'both complete rows are inferred')
  assert.equal(summary.inferredAtLatestRevision, 1, 'only one of them is the latest revision')
  assert.deepEqual(summary.inferredAtLatestRevisionProjects, [
    { project: 'paper', revision: 'r2', to: 'built', population: 'sweep' },
  ])
  assert.equal(summary.atLatestRevision, 1)
})

test('a latest revision restored from a failed or killed row adds nothing to the inferred count', () => {
  const older = { ...stranded('r1'), acceptSeq: 10 }
  const latest = { ...stranded('r2'), acceptSeq: 20 }
  const { writes } = plan([older, latest], { r1: row(11, 'complete'), r2: row(21, 'killed', 'superseded') })
  const summary = summarizeReconciliation({ writes, skips: [] })

  assert.equal(summary.inferred, 1, 'the complete row only')
  assert.equal(summary.inferredAtLatestRevision, 0, 'the latest revision was read, not inferred')
  assert.deepEqual(summary.inferredAtLatestRevisionProjects, [])
  assert.equal(summary.atLatestRevision, 1, 'it is still the latest revision, just not an inferred one')
})

test('an entry with no usable timestamp is reported as undated rather than bucketed', () => {
  const undated = { project: 'paper', sourceRevision: 'r1', build: { state: 'pending' } }
  const { writes } = plan([undated], { r1: row(11, 'failed') })
  assert.equal(writes[0].population, 'undated')
  const summary = summarizeReconciliation({ writes, skips: [] })
  assert.equal(summary.byPopulation.undated.writes, 1)
  assert.equal(summary.byPopulation.sweep, undefined)
})
