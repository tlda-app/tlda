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
  return trustedIdleExclusion(agent, { daemonless }) === null
}

function trustedIdleExclusion(agent, { daemonless }) {
  if (!agent) return 'no-roster-row'
  if (agent.dead) return 'dead'
  if (agent.human) return 'human'
  if (agent.metadata?.shell) return 'shell'
  if (daemonless(agent.route_daemon_key)) return 'no-daemon-session'
  return null
}

// One alive agent's entry in the trusted-idle map: its idle seconds, or the
// reason it has none, so a reader can tell an agent that is not idle from one
// that was not measured.
export function trustedIdleEntry({ agent, runtime, evidence, nowMs, lastActivityAtMs = null, daemonless }) {
  const excluded = trustedIdleExclusion(agent, { daemonless })
  if (excluded) return { excluded }
  if (runtime?.status !== 'awake') return { excluded: `status-${runtime?.status ?? 'unknown'}` }
  if (runtime.activity === 'thinking' || runtime.activity === 'compacting') return { excluded: runtime.activity }
  const aliveSinceMs = Number(evidence?.alive_since_ms)
  if (!Number.isFinite(aliveSinceMs)) return { excluded: 'no-alive-since' }
  const idleMs = trustedIdleMs({
    nowMs,
    aliveSinceMs,
    lastActivityAtMs,
    idleSinceMs: runtime.activity === 'idle' ? evidence?.idle_since_ms ?? null : null,
  })
  return { idleSeconds: Math.floor(idleMs / 1000) }
}
