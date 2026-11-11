// One input path for all status evidence into the daemon's machines.
//
// Every status source — process probe, hooks, transcript tails, structured
// harness events, pane scraping, server-observed acts — is evidence, none
// of them a status. The
// machines decide; the server reports the verdict. Sources call
// admitEvidence() and set only the fields they can prove; omitting a field
// is how a source declines to speak, and the machines treat omission as
// silence, never as a negative.
//
// This module is one function with callers, not a registry: sources are not
// registered, journalled, or plugged in. The envelope shape is the whole
// contract:
//
//   { agentId, source, atMs, process?, activity?, tool? }
//
//   agentId   fleet id. Required.
//   source    one of EVIDENCE_SOURCE. Required. Provenance for the log.
//   atMs      when observed, source clock. Required. Evidence older than
//             EVIDENCE_STALE_MS is dropped: a stale sighting must not move
//             a machine.
//   process   'alive' | 'dead'. Present ONLY when the source observes
//             process existence. A missing hook is silence, not death, so
//             only the probe and harness terminal events set this.
//   activity  'thinking' | 'idle' | 'compacting' | 'active' | 'unknown'.
//             Toil evidence. 'active' means observed doing something,
//             classification pending (transcript rows). 'unknown' means
//             observed with no reading (pane capture failed) — distinct
//             from omission, which means no observation at all. Never
//             implies process on its own.
//   tool      optional context carried through to the activity reading
//             (which tool is acting). Metadata, not evidence.
//
// Invalid envelopes are dropped with a warning, never thrown: a malformed
// call must not break the sweep it arrived in. Pane scrape claiming
// process is a caller bug — dead panes capture fine — so the claim is
// dropped (the activity half is still admitted) and warned.
//
// One cross-machine edge lives here, because admission is the only place
// that sees both results: when the liveness machine reaches hibernating
// on a dead sighting, the activity machine's open turn (if any) closes.
// Death ends the turn — a crashed agent must not pin thinking. Only the
// confirmed verdict closes: a first dead sighting lands in dying, and a
// flap must not end a live turn.

import { BINDING_STATE } from './agent-liveness.mjs'

export const EVIDENCE_SOURCE = Object.freeze({
  PROCESS_PROBE: 'process-probe',
  HOOK: 'hook',
  TRANSCRIPT: 'transcript',
  HARNESS_EVENT: 'harness-event',
  PANE_SCRAPE: 'pane-scrape',
  SERVER_OBSERVED: 'server-observed',
})

const SOURCES = new Set(Object.values(EVIDENCE_SOURCE))
const PROCESSES = new Set(['alive', 'dead'])
const ACTIVITIES = new Set(['thinking', 'idle', 'compacting', 'active', 'unknown'])

// Sweeps run every few seconds and hooks fire in seconds; only forwarded
// evidence can be old, and a minute is generous for any of it.
export const EVIDENCE_STALE_MS = 60_000

export function createEvidenceAdmission({ liveness, activity, log, now = () => Date.now() } = {}) {
  // Drops are log-only: no counter, no alert, no surface. A quiet log is an
  // unchecked instrument, not proof — grep for 'evidence dropped' before
  // believing a window was clean.
  function drop(reason, envelope) {
    log?.warn?.(`evidence dropped (${reason}): agent=${envelope?.agentId || '?'} source=${envelope?.source || '?'}`)
  }

  return function admitEvidence(envelope = {}) {
    const { agentId, source, atMs, tool } = envelope
    let { process, activity: activityValue } = envelope
    if (!agentId || typeof agentId !== 'string') return drop('no agent', envelope)
    if (!SOURCES.has(source)) return drop('unknown source', envelope)
    if (!Number.isFinite(atMs)) return drop('no observation time', envelope)
    // A transcript record from the live tail is new to its reader however old
    // its timestamp: under load the reader runs minutes behind, and dropping
    // what it reads late discarded live turns wholesale (1,348 drops in the
    // 04:00 UTC hour on 2026-11-11, at load 40-60), leaving working agents at
    // `unknown`. History is excluded where it is read, by the catchup gate,
    // and a reader behind the file cannot confirm idle (transcript-not-caught-up).
    const liveTranscript = source === EVIDENCE_SOURCE.TRANSCRIPT && envelope.live === true
    if (!liveTranscript && now() - atMs > EVIDENCE_STALE_MS) {
      // A missed old work edge cannot authorize a destructive decision from
      // an older idle fact. It remains stale for status, and idle is unknown.
      if (activityValue !== undefined) activity?.invalidateIdle?.(agentId)
      return drop('stale', envelope)
    }
    if (process !== undefined && !PROCESSES.has(process)) return drop('bad process claim', envelope)
    if (activityValue !== undefined && !ACTIVITIES.has(activityValue)) return drop('bad activity claim', envelope)
    if (source === EVIDENCE_SOURCE.PANE_SCRAPE && process !== undefined) {
      log?.warn?.(`evidence dropped (scrape claims process): agent=${agentId}; activity half admitted`)
      process = undefined
    }
    if (tool !== undefined && typeof tool !== 'string') return drop('bad tool', envelope)
    for (const key of ['openedToolIds', 'closedToolIds']) {
      if (envelope[key] !== undefined && (!Array.isArray(envelope[key]) || envelope[key].length > 64
        || envelope[key].some(id => typeof id !== 'string' || !id || id.length > 256))) {
        activity?.invalidateIdle?.(agentId)
        return drop('bad tool edges', envelope)
      }
    }
    const meta = {
      source, atMs, tool: tool ?? null,
      ...(source === EVIDENCE_SOURCE.PANE_SCRAPE && typeof envelope.ready === 'boolean' ? { ready: envelope.ready } : {}),
      ...(source === EVIDENCE_SOURCE.PANE_SCRAPE && envelope.ready === true && Number.isFinite(envelope.idleSinceMs)
        && envelope.idleSinceMs <= atMs ? { idleSinceMs: envelope.idleSinceMs } : {}),
      ...(source === EVIDENCE_SOURCE.TRANSCRIPT && typeof envelope.turnId === 'string' ? { turnId: envelope.turnId } : {}),
      ...(source === EVIDENCE_SOURCE.TRANSCRIPT ? {
        completed: envelope.completed === true,
        ...(typeof envelope.pendingInput === 'boolean' ? { pendingInput: envelope.pendingInput } : {}),
        openedToolIds: envelope.openedToolIds || [], closedToolIds: envelope.closedToolIds || [],
        ...(typeof envelope.transcriptBinding === 'string' && Number.isSafeInteger(envelope.recordKey)
          ? { transcriptBinding: envelope.transcriptBinding, recordKey: envelope.recordKey } : {}),
      } : {}),
    }
    const processResult = process !== undefined ? liveness?.consumeProcess?.(agentId, process, meta) : undefined
    if (process === 'dead' && processResult === BINDING_STATE.HIBERNATING) {
      activity?.invalidateIdle?.(agentId)
      activity?.closeTurn?.(agentId)
    }
    return {
      process: processResult,
      activity: activityValue !== undefined ? activity?.consumeActivity?.(agentId, activityValue, meta) : undefined,
    }
  }
}
