// Per-daemon facts from the daemon-capabilities event: whether a daemon
// allows terminal input, and its transport health. The server used to change
// every agent row on a daemon when it disconnected or reconnected (~3,327 rows,
// ~10 MB per event); it now sends this map instead and keeps the row fields
// only for older clients. Readers derive an agent's values from its daemon,
// falling back to the row when the map has no entry for that daemon yet.
const TRANSPORT_BOUNDARIES = new Set(['transport-connected', 'transport-disconnected'])
const _byDaemon = new Map()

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

// The agent's metadata with its daemon's current transport health in place of
// a transport copy the row may hold from before the daemon last changed. An
// agent's own health (any other boundary) is left as it is.
export function effectiveAgentMetadata(agent) {
  const metadata = agent?.metadata || {}
  const transport = daemonCapabilityFor(agent)?.transport
  if (!transport) return metadata
  const own = metadata.activityHealth
  if (own && !TRANSPORT_BOUNDARIES.has(own.boundary)) return metadata
  const incidents = metadata.activityHealthIncidents && typeof metadata.activityHealthIncidents === 'object'
    ? Object.fromEntries(Object.entries(metadata.activityHealthIncidents).filter(([, i]) => !TRANSPORT_BOUNDARIES.has(i?.boundary)))
    : metadata.activityHealthIncidents
  return { ...metadata, activityHealth: { ...(own || {}), ...transport }, activityHealthIncidents: incidents }
}
