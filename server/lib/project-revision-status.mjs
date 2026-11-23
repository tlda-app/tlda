// Whether a build is in progress is the build queue's to say. A lifecycle row's
// `pending` or `leased` build phase is read through the queue submission it
// names (`acceptSeq`): still pending or running, it is building; settled, it is
// what the queue settled it as. Stored, the word outlived its attempt: on 31
// October 2026 a re-admission reset 359 settled rows to `pending`, and the ten
// that were their project's latest read `building` with no build, bregman among
// them. A row whose submission this queue does not hold, or holds for another
// build, is `unresolved`, saying which: nothing here is building it, and a
// revision promoted from another server names that server's submission, which
// only a submission for the same project and revision can be.
let readSubmission = null
export function setBuildSubmissionReader(reader) { readSubmission = typeof reader === 'function' ? reader : null }

// The queue's settled outcome, with the reason the queue holds for it.
function settledBuild(queued) {
  if (queued.state === 'complete') {
    return { state: 'built', result: { ok: true, reconstructedFrom: 'a settled complete queue row whose worker recorded no result' } }
  }
  if (queued.state === 'failed') {
    return { state: 'build_failed', result: { ok: false, error: queued.reason || 'build worker exited without recording a reason' } }
  }
  if (queued.state === 'killed' && queued.reason === 'superseded') {
    return { state: 'superseded', result: { ok: false, reasonCode: queued.reason, reason: 'a newer revision replaced this build while it was queued' } }
  }
  if (queued.state === 'killed' && queued.reason === 'needs-rebase') {
    return { state: 'superseded', result: { ok: false, reasonCode: queued.reason, reason: 'the project head is not an ancestor of this revision, so this build is behind what the project holds' } }
  }
  if (queued.state === 'killed') {
    return { state: 'cancelled', result: { ok: false, reason: queued.reason || 'this build was stopped without a recorded reason' } }
  }
  return { state: 'cancelled', result: { ok: false, reason: `the build queue settled this revision as ${JSON.stringify(queued.state)}, a state this server does not recognize` } }
}

/** A lifecycle row's build phase, with a pending one read through the queue. */
export function buildAsQueued(row, { submission = readSubmission } = {}) {
  if (!submission || !['pending', 'leased'].includes(row?.build?.state) || row.acceptSeq == null) return row?.build
  const queued = submission(row.acceptSeq)
  if (!queued) {
    return { ...row.build, state: 'unresolved', result: { ok: false, reason: `submission ${row.acceptSeq} is not in this queue` } }
  }
  if (queued.project !== row.project || queued.revision !== row.sourceRevision) {
    return { ...row.build, state: 'unresolved', result: { ok: false, reason: `submission ${row.acceptSeq} in this queue is for ${queued.project} at ${String(queued.revision).slice(0, 12)}, not this revision` } }
  }
  if (['pending', 'running'].includes(queued.state)) return row.build
  return { ...row.build, ...settledBuild(queued), settledInQueue: queued.state }
}

export function projectRevisionStatus(lifecycles, { submission = readSubmission } = {}) {
  const latest = [...(lifecycles || [])].sort((a, b) => (b.acceptSeq ?? 0) - (a.acceptSeq ?? 0))[0] || null
  if (!latest) return { status: 'unknown', phase: null, sourceRevision: null, acceptSeq: null }
  const revision = { ...latest, build: buildAsQueued(latest, { submission }) }
  const phases = ['build', 'version']
  const failed = phases.find(phase => ['build_failed', 'version_failed'].includes(revision[phase]?.state))
  const pending = phases.find(phase => ['pending', 'leased'].includes(revision[phase]?.state))
  const terminal = revision.build?.state
  return {
    // `partial` is a terminal state with its own word because the fallthrough
    // is `success`: a build that drained its queue with failed units
    // published what rendered and left the rest standing, and reading that
    // as success is how a fully-stubbed book reported green on 2026-09-29.
    status: failed ? 'error'
      : pending ? 'building'
        : terminal === 'cancelled' ? 'cancelled'
          : terminal === 'superseded' ? 'superseded'
            : terminal === 'unresolved' ? 'unresolved'
            : terminal === 'not_required' ? 'not_required'
              : terminal === 'partial' ? 'partial'
                : 'success',
    phase: failed || pending || null,
    sourceRevision: revision.sourceRevision,
    acceptSeq: revision.acceptSeq,
    build: revision.build,
    version: revision.version,
    mirror: revision.mirror,
  }
}
