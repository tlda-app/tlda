// Sustained channel-gap counting: when the server keeps reporting "no usable
// channel" for an agent whose process is alive, a lone symptom is transient —
// a reconnect window, and deliveries flow around it (measured 9/28 23:50Z–
// 9/29 00:01Z: three singletons with the agent chatting straight through) —
// while a repeat is the gap: the notification has nowhere to go and no one
// is told.
//
// The daemon owns this count the way it owns the suggest-restart cooldown:
// in-memory per-agent state, because the remedy for either symptom is
// unchanged and only the VISIBILITY needs the history. A daemon restart
// clears it; the bounded worst case is the gap re-firing after two more
// symptoms.
//
// This settles nothing about docs/notifications-and-liveness.md open point 7
// (what the daemon should DO about no-channel on a live process). The
// emission this count gates is an observation relayed to the server —
// `channel-unreachable`, carried on the daemon→server wire next to
// `process-liveness` — not a remedy. The server writes down what it is told
// and broadcasts it; it keeps no memory of its own.

// A repeat, not a singleton: the second consecutive no-op remedy is what
// distinguishes the gap from a reconnect window.
export const CHANNEL_UNREACHABLE_THRESHOLD = 2

// While the gap continues, re-emit at most this often, carrying the updated
// consecutive count. Symptoms arrive only when someone notifies the agent,
// so without this a popular dead agent would broadcast per notification.
export const CHANNEL_UNREACHABLE_REMIND_MS = 15 * 60 * 1000

// The symptoms that mean "no usable channel", as opposed to channel-silent
// (a socket exists but is slow) and channel-refused (the MCP answered).
export function isChannelGapSymptom(symptom) {
  return symptom === 'no-channel' || symptom === 'channel-closed'
}

/**
 * Record one no-op remedy for a channel-gap symptom.
 *
 * `state` is a Map of agent id to { count, sinceMs, lastEmitMs }, owned by
 * the caller. Returns { count, sinceMs, emit }: the consecutive count, when
 * the run started, and whether to emit `channel-unreachable` now.
 */
export function noteChannelGapNoOp(state, agentId, nowMs = Date.now()) {
  const prev = state.get(agentId)
  const entry = prev
    ? { count: prev.count + 1, sinceMs: prev.sinceMs, lastEmitMs: prev.lastEmitMs }
    : { count: 1, sinceMs: nowMs, lastEmitMs: 0 }
  const emit = entry.count >= CHANNEL_UNREACHABLE_THRESHOLD &&
    (entry.lastEmitMs === 0 || (nowMs - entry.lastEmitMs) >= CHANNEL_UNREACHABLE_REMIND_MS)
  if (emit) entry.lastEmitMs = nowMs
  state.set(agentId, entry)
  return { count: entry.count, sinceMs: entry.sinceMs, emit }
}

// Any evidence the gap is over — a process that had to be started, a socket
// that exists (channel-silent), an MCP that answered (channel-refused) —
// ends the run. Stale, cooldown-skipped, and failed remedies are not
// evidence either way and leave the count alone.
export function clearChannelGap(state, agentId) {
  state.delete(agentId)
}
