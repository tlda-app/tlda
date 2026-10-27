// The comparison key for an agent row in the agents-delta broadcast.
//
// The broadcast sends an agent only when its row changed since the last one
// sent. The row carries fields that change without the agent changing:
// `runtime_status.updated_at` is the time the row was built, so it differed on
// every read (400 of 400 agents sampled ten minutes apart, 2026-10-25), and the
// activity-health heartbeat stamps move on every healthy heartbeat. Comparing
// whole rows therefore never matched, and after a restart all 3,355 re-declared
// agents (~9.3 MB) went to every browser. These fields are left out of the
// comparison only, and the health stamps only while health is ok; a row that
// is sent still carries them. A change of health state still sends the row.
import { ACTIVITY_HEALTH_BOUNDARIES, activityHealthForProjection, isActivityHealthOk } from '../../shared/activity-health.mjs'

// Daemon-derived parts of a row. A daemon disconnect or hello writes transport
// health into every agent on that daemon, raises or clears a transport
// incident for each, and flips terminalInputAllowed, so one daemon event used
// to change all ~3,327 rows on mini:testing and send ~10 MB to every browser
// three times per restart (2026-10-25, P21). That fact now travels once per
// daemon in agents-delta's daemonCapabilities map; the row keeps the fields
// for old clients, but they are left out of the comparison.
const TRANSPORT_BOUNDARIES = new Set([
  ACTIVITY_HEALTH_BOUNDARIES.TRANSPORT_CONNECTED,
  ACTIVITY_HEALTH_BOUNDARIES.TRANSPORT_DISCONNECTED,
  ACTIVITY_HEALTH_BOUNDARIES.TRANSPORT_NOT_SEEN,
])

export function isTransportHealth(health) {
  return !!health && typeof health === 'object' && TRANSPORT_BOUNDARIES.has(health.boundary)
}

function withoutTransport(metadata) {
  if (!metadata || typeof metadata !== 'object') return metadata
  const incidents = metadata.activityHealthIncidents
  const ownIncidents = incidents && typeof incidents === 'object'
    ? Object.entries(incidents).filter(([, incident]) => !isTransportHealth(incident))
    : []
  return {
    ...metadata,
    activityHealth: isTransportHealth(metadata.activityHealth) ? null : metadata.activityHealth,
    // No incidents and only transport incidents key the same.
    activityHealthIncidents: ownIncidents.length ? Object.fromEntries(ownIncidents) : undefined,
  }
}

const VOLATILE_HEALTH_FIELDS = ['ts', 'lastKnownGoodAt']

// Only a healthy agent's stamps are heartbeat noise. For unavailable or unknown
// health the directory shows how long ago lastKnownGoodAt was; and while an
// incident is uncleared, the projection compares ts with when it was raised, so
// a moving ts can turn the shown state back to ok. In either case they stay in
// the key.
function hasUnclearedIncident(metadata) {
  const incidents = metadata?.activityHealthIncidents
  return !!incidents && typeof incidents === 'object' &&
    Object.values(incidents).some(incident => incident && !incident.clearedAt)
}

function withoutHealthStamps(health, keepStamps) {
  if (!health || typeof health !== 'object' || keepStamps || !isActivityHealthOk(health)) return health
  const out = { ...health }
  for (const field of VOLATILE_HEALTH_FIELDS) delete out[field]
  return out
}

export function stableAgentKey(agent) {
  const runtime = agent?.runtime_status
  const metadata = withoutTransport(agent?.metadata)
  const keepStamps = hasUnclearedIncident(metadata)
  const evidenceHealth = runtime?.evidence?.activity_health
  const stable = {
    // What the directory will show from the agent's own state, so a change in
    // it always broadcasts; daemon transport is in daemonCapabilities.
    projectedHealthState: activityHealthForProjection(metadata || {})?.state ?? null,
    ...agent,
    terminalInputAllowed: undefined,
    ...(runtime && typeof runtime === 'object' ? {
      runtime_status: {
        ...runtime,
        updated_at: undefined,
        ...(runtime.evidence && typeof runtime.evidence === 'object' ? {
          evidence: {
            ...runtime.evidence,
            activity_health: isTransportHealth(evidenceHealth) ? null : withoutHealthStamps(evidenceHealth, keepStamps),
          },
        } : {}),
      },
    } : {}),
    ...(metadata && typeof metadata === 'object' ? {
      metadata: { ...metadata, activityHealth: withoutHealthStamps(metadata.activityHealth, keepStamps) },
    } : {}),
  }
  return JSON.stringify(stable)
}

// Record each row's key as already sent, without overwriting a newer one.
// A row whose agent has a change waiting to be broadcast is skipped: the store
// read may already include that change, and recording it as sent would
// suppress it.
export function seedAgentKeys(lastKeys, rows, isPending = () => false) {
  for (const row of rows || []) {
    if (row?.id && !lastKeys.has(row.id) && !isPending(row.id)) lastKeys.set(row.id, stableAgentKey(row))
  }
}

// The row to broadcast for an agent, or null when nothing about the agent
// changed. It is compared before daemon transport is projected into it
// (`project` is the server's daemonTransport.projectAgent) and projected only
// when sent, so a daemon disconnect or hello, which changes every projected
// row on that daemon, resends none of them.
export function agentRowToSend(lastKeys, storedRow, project = row => row) {
  return agentRowChanged(lastKeys, storedRow) ? project(storedRow) : null
}

// Agents whose row was broadcast while their daemon was down. Such a row
// carries the outage in place of the agent's own health, so an own-health
// change made during the outage never reached clients; at the daemon's hello
// these rows are sent again, projected with the current own health. Only
// agents that changed during the outage are recorded.
const OUTAGE_BOUNDARIES = new Set([
  ACTIVITY_HEALTH_BOUNDARIES.TRANSPORT_DISCONNECTED,
  ACTIVITY_HEALTH_BOUNDARIES.TRANSPORT_NOT_SEEN,
])

export function createOutageRowLedger() {
  const byDaemon = new Map()
  return {
    noteSent(row) {
      const daemonKey = row?.route_daemon_key
      if (!daemonKey || !OUTAGE_BOUNDARIES.has(row?.metadata?.activityHealth?.boundary)) return
      if (!byDaemon.has(daemonKey)) byDaemon.set(daemonKey, new Set())
      byDaemon.get(daemonKey).add(row.id)
    },
    takeForHello(daemonKey) {
      const ids = [...(byDaemon.get(daemonKey) || [])]
      byDaemon.delete(daemonKey)
      return ids
    },
  }
}

// Whether a row differs from the last one sent; when it does, it becomes the
// last one sent.
export function agentRowChanged(lastKeys, row) {
  const key = stableAgentKey(row)
  if (lastKeys.get(row.id) === key) return false
  lastKeys.set(row.id, key)
  return true
}

// The daemons that route at least one of these agents.
export function routedDaemonKeySet(agentRows) {
  const keys = new Set()
  for (const agent of agentRows || []) if (agent?.route_daemon_key) keys.add(agent.route_daemon_key)
  return keys
}

// The routed-daemon set, read from the roster once and kept until something
// that can change it (a route set, a death, a revival, a daemon transition)
// invalidates it, so building the map does not re-read the roster each time.
export function createRoutedDaemonKeys(readAgents) {
  let keys = null
  return {
    async get() {
      keys ??= routedDaemonKeySet(await readAgents())
      return keys
    },
    invalidate() { keys = null },
  }
}

// One entry per daemon key given. A daemon with no live agents is left out of
// the keys, so the map names no machine that the agent rows don't.
export function daemonCapabilityEntries(daemonKeys, entryFor) {
  const entries = {}
  for (const daemonKey of daemonKeys || []) entries[daemonKey] = entryFor(daemonKey)
  return entries
}

// The entries of the daemon-capabilities event that changed since the last
// broadcast. `snapshot` maps daemon key to its current entry; `lastSent`
// remembers what each key last sent. A key that has left the snapshot is sent
// as null, which tells clients to drop it.
export function changedDaemonCapabilities(lastSent, snapshot) {
  const changed = {}
  for (const [daemonKey, entry] of Object.entries(snapshot || {})) {
    const json = JSON.stringify(entry)
    if (lastSent.get(daemonKey) === json) continue
    lastSent.set(daemonKey, json)
    changed[daemonKey] = entry
  }
  for (const daemonKey of [...lastSent.keys()]) {
    if (Object.hasOwn(snapshot || {}, daemonKey)) continue
    lastSent.delete(daemonKey)
    changed[daemonKey] = null
  }
  return changed
}

// Sent to the same sockets as agent rows through the same push gate (the
// server's sendFleetPush): when fleet authentication is required, only sockets
// that passed the verified upgrade and are currently bound; otherwise every
// fleet socket.
export function sendDaemonCapabilities(sockets, data, push) {
  const frame = JSON.stringify({ event: 'daemon-capabilities', data })
  for (const ws of sockets) {
    try { push(ws, frame) } catch { /* a closing socket is dropped by its close handler */ }
  }
}
