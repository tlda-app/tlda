// Each fleet daemon's websocket transport state, held once per daemon.
//
// A daemon hello or disconnect used to write transport health into every agent
// on that daemon and raise or clear an incident for each: about 3,300 store
// writes per transition on mini:testing, 3.3-6.2 s of every hello on the
// shared daemon message chain (2026-10-25). The state lives here instead, in
// memory: it describes a live connection, and after a server restart no daemon
// is connected until its hello. Agent rows get it on the way out through
// projectAgent.
import { isActivityHealthOk, projectAgentActivityHealth } from '../../shared/activity-health.mjs'

export function createDaemonTransport() {
  const byDaemon = new Map()

  // `incident` is the daemon's transport incident: raised when it disconnects,
  // cleared at its next hello.
  function record(daemonKey, { state, boundary, reason = null, ts }) {
    if (!daemonKey) return null
    const previous = byDaemon.get(daemonKey) || null
    const open = previous?.incident && !previous.incident.clearedAt ? previous.incident : null
    const ok = isActivityHealthOk({ state })
    const entry = {
      state,
      boundary,
      reason,
      ts,
      lastConnectedAt: ok ? ts : previous?.lastConnectedAt || null,
      incident: ok
        ? (open ? { ...open, clearedAt: ts } : previous?.incident || null)
        : (open || { boundary, raisedAt: ts, clearedAt: null }),
    }
    byDaemon.set(daemonKey, entry)
    return entry
  }

  function get(daemonKey) {
    return daemonKey ? byDaemon.get(daemonKey) || null : null
  }

  // The agent row with its daemon's transport projected into both copies of
  // its activity health: metadata.activityHealth and
  // runtime_status.evidence.activity_health.
  function projectAgent(agent) {
    if (!agent || agent.human) return agent
    const transport = get(agent.route_daemon_key)
    if (!transport) return agent
    const metadata = projectAgentActivityHealth(agent.metadata || {}, transport)
    const runtime = agent.runtime_status
    return {
      ...agent,
      metadata,
      ...(runtime?.evidence && typeof runtime.evidence === 'object' ? {
        runtime_status: { ...runtime, evidence: { ...runtime.evidence, activity_health: metadata.activityHealth || null } },
      } : {}),
    }
  }

  return { record, get, projectAgent }
}
