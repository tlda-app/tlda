/**
 * Restore a revision's settled build phase from its own queue row.
 *
 * WHY THIS EXISTS. A duplicate admission of a terminal queue row used to be
 * recorded as a new build attempt, which made `recordRevisionAdmission` clear
 * the previous attempt's disposition and write `build: pending` for an attempt
 * that never came. `server/lib/build-queue.mjs` no longer does that, but the
 * entries already written stay as they are: nothing re-admits them, the
 * proposal admission handler sends `retryTerminal` only for a revision with no
 * lifecycle row at all, `rerunFailedRevision` refuses a complete row by design,
 * and `rebuildMissingArtifacts` needs a measured artifact cache miss. So a
 * revision stranded at `pending` has no supported way back, and the projects
 * whose latest revision is one of them report `building` with no worker.
 *
 * WHAT IT MAY AND MAY NOT DO. A revision's true terminal state is its own queue
 * row's state, and that is the only thing written here. The `version` records
 * the reset deleted are NOT reconstructed: they existed only for revisions that
 * reached versioning, their only live reader is `projectRevisionStatus`, and
 * their `shadowVersion` payload is read by nothing -- so restoring the build
 * phase makes the project read correctly and the lost records cost provenance
 * rather than function. `acceptSeq` is left exactly as it is: the reset
 * overwrote it with the queue row's own id, replacing a value that was stale
 * wherever it differed, and the present values agree with the queue rows that
 * are the authority on submission order. Restoring the old ones would
 * reintroduce the staleness.
 *
 * The plan is pure so that what would be written can be read before anything
 * is. `planLifecycleReconciliation` decides; the caller writes.
 */

import { projectRevisionStatus } from './project-revision-status.mjs'

/**
 * The 31 October 2026 reset, bounded generously around the measured sweep
 * (09:41:09 to 09:48:03 UTC). Entries outside it are older and come from a
 * different defect -- a killed submission that never recorded a disposition --
 * so the plan reports the two populations separately rather than averaging a
 * verdict over both.
 */
export const SWEEP_WINDOW = {
  from: Date.parse('2026-10-31T09:40:00.000Z'),
  to: Date.parse('2026-10-31T09:49:00.000Z'),
}

/** A build phase that has not settled. These are the entries worth examining. */
const UNSETTLED = ['pending', 'leased']

const TERMINAL_ROW_STATES = ['complete', 'failed', 'killed']

/**
 * The phase a terminal queue row implies.
 *
 * `complete` is the one that cannot be read off the row exactly. The worker
 * writes `built` when it rendered output and `not_required` when the revision
 * published source and rendered nothing (`build-dispatch.mjs`, the
 * `replacedItems.includes('output')` branch), and the queue row records
 * `complete` for both. So `built` here is an INFERENCE, flagged as one, and the
 * plan counts those separately -- a caller must be able to see how many of its
 * writes are inferred rather than read. The dangerous third reading, `partial`,
 * has no producer in the current code: `projectRevisionStatus` reads the word
 * but nothing writes it, so this cannot mask a build that left error pages
 * standing.
 */
export function phaseForTerminalRow(row) {
  const reason = row.terminal_reason || null
  if (row.state === 'complete') {
    return {
      state: 'built',
      inferred: 'a complete row records neither built nor not_required; the worker distinguishes them and the row does not',
      result: { ok: true, restoredFrom: 'build-queue-row', queueRowState: row.state },
    }
  }
  if (row.state === 'failed') {
    return {
      state: 'build_failed',
      inferred: null,
      result: {
        ok: false,
        error: reason || 'this build failed; its recorded reason did not survive the lifecycle reset',
        restoredFrom: 'build-queue-row',
        queueRowState: row.state,
      },
    }
  }
  if (row.state === 'killed') {
    // The same split `recordDisposition` makes: `superseded` and `needs-rebase`
    // both mean a newer revision replaced this build, which is not a failure to
    // report, and `projectRevisionStatus` reads `superseded` for both.
    const superseded = ['superseded', 'needs-rebase'].includes(reason)
    return {
      state: superseded ? 'superseded' : 'cancelled',
      inferred: superseded || reason === 'cancelled'
        ? null
        : `a killed row with reason ${JSON.stringify(reason)} is read as cancelled`,
      result: {
        ok: false,
        reason: reason === 'needs-rebase'
          ? 'the project head is not an ancestor of this revision, so this build is behind what the project holds'
          : superseded
            ? 'a newer revision replaced this build while it was queued'
            : reason || 'this build was stopped; its recorded reason did not survive the lifecycle reset',
        restoredFrom: 'build-queue-row',
        queueRowState: row.state,
      },
    }
  }
  return null
}

function populationOf(lifecycle) {
  const at = Date.parse(lifecycle.build?.updatedAt || lifecycle.updatedAt || '')
  if (!Number.isFinite(at)) return 'undated'
  return at >= SWEEP_WINDOW.from && at < SWEEP_WINDOW.to ? 'sweep' : 'older'
}

/**
 * Decide what to restore, without writing anything.
 *
 * `lifecycles` are the journal rows for one project. `queueRowFor(revision)`
 * returns that revision's queue row or null, and `isRunning(revision)` reports
 * whether a worker is live for it -- a revision with a running worker is left
 * alone whatever its row says, because the worker is about to record its own
 * disposition and this must never race it.
 */
export function planLifecycleReconciliation(project, lifecycles, { queueRowFor, isRunning = () => false }) {
  const writes = []
  const skips = []
  // WHICH REVISION A PERSON ACTUALLY SEES. `projectRevisionStatus` picks the
  // highest `acceptSeq`, and the project record the app serves overlays its
  // `buildStatus` from exactly that (`server/routes/projects.mjs`, both the
  // list route and project info). So a restored phase on the latest revision
  // reaches the build-currency pill, and a restored phase on any other
  // revision is bookkeeping nobody reads. The same call is used here as the
  // API makes, rather than a second ranking rule that could disagree with it.
  // Computed before the writes because restoring a phase does not touch
  // `acceptSeq`, so the answer is the same afterwards.
  const latestRevision = projectRevisionStatus(lifecycles || []).sourceRevision
  for (const lifecycle of lifecycles || []) {
    const revision = lifecycle.sourceRevision
    const from = lifecycle.build?.state ?? null
    const entry = { project, revision, from, population: populationOf(lifecycle) }
    // Already settled. Not in the population at all, and not touched: a journal
    // that agrees with its queue row is already right.
    if (!UNSETTLED.includes(from)) {
      skips.push({ ...entry, skipped: 'already-settled' })
      continue
    }
    if (isRunning(revision)) {
      skips.push({ ...entry, skipped: 'worker-running' })
      continue
    }
    const row = queueRowFor(revision)
    if (!row) {
      // No row to read the truth from. Deliberately not guessed: a revision
      // whose queue row is gone has no recoverable terminal state here, and
      // writing one would be the fabrication this must not do.
      skips.push({ ...entry, skipped: 'no-queue-row' })
      continue
    }
    if (!TERMINAL_ROW_STATES.includes(row.state)) {
      // A live build. `pending` in the journal is the truth for this one.
      skips.push({ ...entry, skipped: 'queue-row-live', queueRowState: row.state })
      continue
    }
    const phase = phaseForTerminalRow(row)
    if (!phase) {
      skips.push({ ...entry, skipped: 'unmapped-row-state', queueRowState: row.state })
      continue
    }
    writes.push({
      ...entry,
      to: phase.state,
      inferred: phase.inferred,
      latestRevision: revision === latestRevision,
      queueRowState: row.state,
      queueRowId: row.id,
      queueTerminalReason: row.terminal_reason || null,
      result: phase.result,
    })
  }
  return { writes, skips }
}

/** Counts a reader can check against the scan without re-deriving them. */
export function summarizeReconciliation({ writes, skips }) {
  const tally = (rows, key) => rows.reduce((into, row) => {
    const value = row[key] ?? 'none'
    into[value] = (into[value] ?? 0) + 1
    return into
  }, {})
  const byPopulation = {}
  for (const population of ['sweep', 'older', 'undated']) {
    const rows = writes.filter(write => write.population === population)
    if (!rows.length) continue
    byPopulation[population] = {
      writes: rows.length,
      projects: new Set(rows.map(row => row.project)).size,
      toState: tally(rows, 'to'),
      fromQueueRowState: tally(rows, 'queueRowState'),
      inferred: rows.filter(row => row.inferred).length,
    }
  }
  // THE INFERRED WRITES THAT ANYONE CAN SEE. An inferred `built` matters only
  // where it can drive a display, and that means the project's latest
  // revision: the served `buildStatus` is `projectRevisionStatus`'s verdict
  // over the highest `acceptSeq`, and the build-currency pill reads it. On a
  // superseded revision the same write is bookkeeping. Named rather than
  // counted alone, because if any exist the question is which projects, before
  // the write rather than after.
  const inferredAtLatest = writes.filter(write => write.inferred && write.latestRevision)
  return {
    writes: writes.length,
    projects: new Set(writes.map(write => write.project)).size,
    inferred: writes.filter(write => write.inferred).length,
    inferredAtLatestRevision: inferredAtLatest.length,
    inferredAtLatestRevisionProjects: inferredAtLatest.map(write => ({
      project: write.project,
      revision: write.revision,
      to: write.to,
      population: write.population,
    })),
    atLatestRevision: writes.filter(write => write.latestRevision).length,
    byPopulation,
    skipped: skips.length,
    skippedByReason: tally(skips, 'skipped'),
  }
}
