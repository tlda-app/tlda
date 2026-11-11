// How long an awake agent has done nothing, for lifecycle-policy readers such
// as Todd. Pure: the server collects the facts and passes them in.
//
// The daemon's idle edge says when idle began, read from the transcript's
// completed turn, and that survives any restart. Without it the clock starts
// at the last activity this server heard, capped by the start of the current
// alive run, so a rediscovered seat does not inherit an older clock. Both of
// those live only in this server's memory: on 2026-11-10 testing restarted
// every 9-17 minutes and no agent ever reached Todd's 20-minute threshold.
export function trustedIdleMs({ nowMs, aliveSinceMs, lastActivityAtMs = null, idleSinceMs = null }) {
  if (Number.isFinite(idleSinceMs)) return Math.max(0, nowMs - Math.max(idleSinceMs, lastActivityAtMs ?? 0))
  const lastActive = lastActivityAtMs || aliveSinceMs
  return Math.min(nowMs - lastActive, nowMs - aliveSinceMs)
}

// Whether an agent is offered to lifecycle-policy readers at all. Hibernating
// means ending a session a daemon holds; an agent routed to a key no daemon
// greets (a cloud session) has none, and the server sees no activity there, so
// its "idle" was only the time since its turn began (2026-11-11: Todd ordered
// four cloud agents down, likely mid-turn, and each kill waited for a daemon
// that does not exist).
export function trustedIdleCandidate(agent, { daemonless }) {
  if (!agent || agent.dead || agent.human || agent.metadata?.shell) return false
  return !daemonless(agent.route_daemon_key)
}
