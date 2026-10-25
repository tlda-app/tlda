// Per-daemon facts from the daemon-capabilities event: whether a daemon
// allows terminal input, and its transport health. The server used to change
// every agent row on a daemon when it disconnected or reconnected (~3,327 rows,
// ~10 MB per event); it now sends this map instead and keeps the row fields
// only for older clients. Readers derive an agent's values from its daemon,
// falling back to the row when the map has no entry for that daemon yet.
import { projectAgentActivityHealth } from '../../shared/activity-health.mjs'

const _byDaemon = new Map()

// The daemons an incoming daemon-capabilities event brings back up: an entry
// that was down here and arrives up. A row fetched over HTTP while one of them
// was down carries the outage in place of the agent's own health, and nothing
// resends it, so the caller fetches those rows again.
export function daemonsRecoveredBy(data) {
  const entries = data?.entries
  if (!entries || typeof entries !== 'object') return []
  return Object.entries(entries)
    .filter(([daemonKey, entry]) => {
      const before = _byDaemon.get(daemonKey)?.transport
      return before && before.state !== 'ok' && entry?.transport?.state === 'ok'
    })
    .map(([daemonKey]) => daemonKey)
}

// Held agents routed to any of these daemons.
export function heldIdsOnDaemons(agents, daemonKeys) {
  const keys = new Set(daemonKeys)
  return [...new Set((agents || []).filter(a => a?.id && keys.has(a.route_daemon_key)).map(a => a.id))]
}

// A snapshot (sent at login) replaces the whole map; a delta sets entries and
// drops those sent as null. Returns whether anything a reader sees changed.
export function applyDaemonCapabilities(data) {
  const entries = data?.entries
  if (!entries || typeof entries !== 'object') return false
  let changed = false
  if (data.snapshot && _byDaemon.size) { _byDaemon.clear(); changed = true }
  for (const [daemonKey, entry] of Object.entries(entries)) {
    if (entry && typeof entry === 'object') _byDaemon.set(daemonKey, entry)
    else _byDaemon.delete(daemonKey)
    changed = true
  }
  return changed
}

// Without a connection the map can't be kept current, so readers fall back to
// the rows until the next login's snapshot.
export function clearDaemonCapabilities() {
  const had = _byDaemon.size > 0
  _byDaemon.clear()
  return had
}

export function daemonCapabilityFor(agent) {
  const key = agent?.route_daemon_key
  return key ? _byDaemon.get(key) || null : null
}

export function effectiveTerminalInputAllowed(agent) {
  const entry = daemonCapabilityFor(agent)
  if (entry && typeof entry.terminalInputAllowed === 'boolean') return entry.terminalInputAllowed
  return agent?.terminalInputAllowed === true
}

// The agent's metadata as the server projects it, with its daemon's current
// transport: while the daemon is down the outage is shown, over the agent's own
// health; while it is up the agent's own health is, and a transport copy left
// in the row counts as none. The same shared projection as the server's
// daemonTransport.projectAgent, so a row that was not resent for a daemon flip
// still shows the flip.
export function effectiveAgentMetadata(agent) {
  return projectAgentActivityHealth(agent?.metadata || {}, daemonCapabilityFor(agent)?.transport || null)
}
