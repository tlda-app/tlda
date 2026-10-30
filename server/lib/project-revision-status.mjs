export function projectRevisionStatus(lifecycles) {
  const revision = [...(lifecycles || [])].sort((a, b) => (b.acceptSeq ?? 0) - (a.acceptSeq ?? 0))[0] || null
  if (!revision) return { status: 'unknown', phase: null, sourceRevision: null, acceptSeq: null }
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
