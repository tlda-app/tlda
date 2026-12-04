export const SPAWN_MACHINE_PREF_KEY = 'spawn_machine_id'

export function mintableProjects(projects, bindings, route) {
  const key = `${route.machine_id}:${route.env_name}`
  const bound = new Set(bindings.filter(binding => binding.daemonKey === key).map(binding => binding.project))
  return projects.filter(project => !project.archived && bound.has(project.name))
}

function daemonKey(machineId, envName) {
  return `${machineId}:${envName}`
}

// Spawn routing is identity-based, not device-based:
// - fresh spawn naming a machine: that connected daemon, nothing else
// - fresh spawn: caller's configured fleet_prefs.spawn_machine_id
// - anchored fresh spawn: anchor agent's known machine_id
// - respawn/refresh: target agent's known machine_id
// Defaults are deliberately narrow and visible. A non-human agent defaults to
// its own machine; any identity may use the sole connected daemon as bootstrap
// when no preference exists. Multiple connected daemons without a preference
// fail loud instead of guessing.

function connectedDaemonAddresses(daemonConnections) {
  return [...(daemonConnections?.values?.() || [])]
    .filter(ws => ws?._machineId && ws?._envName)
    .map(ws => ({ machine_id: ws._machineId, env_name: ws._envName, key: daemonKey(ws._machineId, ws._envName) }))
}

// The sole connected daemon, or null when there are 0 or (ambiguously) >1. Used as the
// fallback for reviving an address-less seat: a hibernated agent whose machine_id/env_name
// were never persisted used to be un-revivable ("no daemon address configured"); if exactly
// one daemon is connected, that's unambiguously where it should come back.
function soleConnectedDaemon(daemonConnections) {
  const daemons = connectedDaemonAddresses(daemonConnections)
  return daemons.length === 1 ? daemons[0] : null
}

async function getConfiguredSpawnMachine(fleetStore, identity) {
  if (!identity?.id) return null
  const value = await fleetStore.getFleetPref(identity.id, SPAWN_MACHINE_PREF_KEY)
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function splitDaemonKey(value) {
  const idx = String(value || '').indexOf(':')
  if (idx < 1) return { machine_id: String(value || ''), env_name: null }
  return {
    machine_id: String(value).slice(0, idx),
    env_name: String(value).slice(idx + 1) || null,
  }
}

// The address an agent row actually carries. The machine_id/env_name columns
// were dropped from agents on 2026-07-28 (79f00d736); since then the only
// source is the route table, surfaced on every row as route_daemon_key. A
// caller or target read for machine_id sees nothing, so any default below it
// is dead unless the route is consulted. The machine_id read stays for
// plain-object callers; rows always take the route branch.
function knownAddress(agent) {
  if (agent?.machine_id) return { machine_id: agent.machine_id, env_name: agent.env_name || null }
  if (agent?.route_daemon_key) return splitDaemonKey(agent.route_daemon_key)
  return { machine_id: null, env_name: null }
}

function requireConnected(machineId, daemonConnections, context, onDaemonMissing, envName = null) {
  if (!machineId || !envName) {
    const keys = connectedDaemonAddresses(daemonConnections).map(d => d.key).join(', ')
    throw new Error(`${context} has no daemon address configured — cannot spawn agents (connected: ${keys || 'none'})`)
  }
  const key = daemonKey(machineId, envName)
  if (!daemonConnections?.has?.(key)) {
    onDaemonMissing?.(machineId, context, { envName, hasWs: false, readyState: 'missing' })
    throw new Error(`No fleet daemon connected for "${key}" (${context}) — cannot spawn agents`)
  }
  return { machine_id: machineId, env_name: envName }
}

function requireConnectedMachine(machineId, daemonConnections, context, onDaemonMissing) {
  const matches = connectedDaemonAddresses(daemonConnections)
    .filter(d => d.machine_id === machineId)
  if (matches.length === 1) {
    return requireConnected(machineId, daemonConnections, context, onDaemonMissing, matches[0].env_name)
  }
  if (matches.length > 1) {
    throw new Error(
      `${context} has multiple daemon environments configured for "${machineId}" (${matches.map(d => d.key).join(', ')}) — cannot spawn agents`,
    )
  }
  onDaemonMissing?.(machineId, context, { envName: null, hasWs: false, readyState: 'missing' })
  throw new Error(`No fleet daemon connected for machine "${machineId}" (${context}) — cannot spawn agents`)
}

function requireConnectedRoute(route, daemonConnections, context, onDaemonMissing) {
  if (route?.env_name) {
    return requireConnected(route.machine_id, daemonConnections, context, onDaemonMissing, route.env_name)
  }
  return requireConnectedMachine(route?.machine_id, daemonConnections, context, onDaemonMissing)
}

async function normalizeConfiguredSpawnMachine(fleetStore, identity, rawValue, route) {
  if (!identity?.id || !rawValue || !route?.machine_id || !route?.env_name) return
  const normalized = daemonKey(route.machine_id, route.env_name)
  if (rawValue === normalized) return
  await fleetStore.setFleetPref(identity.id, SPAWN_MACHINE_PREF_KEY, normalized)
}

function documentedDefaultMachine(identity, daemonConnections) {
  const daemons = connectedDaemonAddresses(daemonConnections)
  // No special-casing by caller kind (Skip's spec 9/26): a bot, an agent, or a
  // human mints on its own box when it has a route, and all three take the
  // same offered-choice failure when none of them does.
  const own = knownAddress(identity)
  if (own.machine_id) {
    return {
      machine_id: own.machine_id,
      env_name: own.env_name,
      source: 'agent-own-machine',
    }
  }
  if (daemons.length === 1) {
    return {
      machine_id: daemons[0].machine_id,
      env_name: daemons[0].env_name,
      source: 'sole-connected-daemon',
    }
  }
  if (daemons.length === 0) {
    throw new Error('No fleet daemon connected — cannot spawn agents')
  }
  // Genuinely ambiguous (no route, no pref, several daemons): offer the choice
  // the process already knows instead of naming an id and stopping. The setter
  // is operator-only — an agent reader relays it; a human reader runs it.
  const keys = daemons.map(d => d.key).join(', ')
  throw new Error(
    `spawn machine is not configured for ${identity?.id || 'caller'} and ${daemons.length} daemons are connected — set ${SPAWN_MACHINE_PREF_KEY} to one of: ${keys} (operator shell: tlda agent set-mint-machine ${identity?.id || '<agent-id>'} <one of the above>)`,
  )
}

// A machine the caller named for a fresh mint: one of the connected daemons,
// by full key (`air:testing`) or by a machine id only one connected daemon
// carries (`air`). Anything else is refused with the connected list.
export function selectConnectedDaemon(machine, daemonConnections) {
  const wanted = String(machine).trim()
  const daemons = connectedDaemonAddresses(daemonConnections)
  const keys = daemons.map(d => d.key).join(', ') || 'none'
  const exact = daemons.find(d => d.key === wanted)
  if (exact) return { machine_id: exact.machine_id, env_name: exact.env_name }
  const byId = daemons.filter(d => d.machine_id === wanted)
  if (byId.length === 1) return { machine_id: byId[0].machine_id, env_name: byId[0].env_name }
  if (byId.length > 1) {
    throw new Error(`machine "${wanted}" names ${byId.length} connected daemons (${byId.map(d => d.key).join(', ')}) — pick one by its full key`)
  }
  throw new Error(`machine "${wanted}" is not a connected daemon — connected: ${keys}`)
}

export async function resolveSpawnMachine({ caller, targetAgent, fresh, respawn, refresh, machine, fleetStore, daemonConnections, onDaemonMissing }) {
  if (machine != null && machine !== '') {
    if (typeof machine !== 'string' || !machine.trim()) throw new Error(`machine must be a connected daemon key, got ${JSON.stringify(machine)}`)
    if (!fresh || respawn || refresh || targetAgent) {
      throw new Error('machine selects where a fresh mint launches; a wake or anchored spawn goes where its agent lives')
    }
    return { ...selectConnectedDaemon(machine, daemonConnections), source: 'caller-selected-machine' }
  }
  if ((respawn || refresh) && targetAgent) {
    const label = `target ${targetAgent.id || targetAgent.friendly_name || 'agent'}`
    const addr = knownAddress(targetAgent)
    if (addr.machine_id && addr.env_name) {
      return {
        ...requireConnected(addr.machine_id, daemonConnections, label, onDaemonMissing, addr.env_name),
        source: 'target-agent-machine',
      }
    }
    // Address-less seat (no recorded machine_id/env_name) — revive it on the sole
    // connected daemon rather than failing "no daemon address configured".
    const sole = soleConnectedDaemon(daemonConnections)
    if (sole) {
      return {
        ...requireConnected(sole.machine_id, daemonConnections, `${label} (no recorded address → sole daemon)`, onDaemonMissing, sole.env_name),
        source: 'target-agent-machine-defaulted',
      }
    }
    // 0 or ambiguous >1 daemons — keep the original loud failure (can't guess).
    return {
      ...requireConnected(targetAgent.machine_id, daemonConnections, label, onDaemonMissing, targetAgent.env_name),
      source: 'target-agent-machine',
    }
  }
  if (respawn || refresh) {
    throw new Error('respawn/refresh target agent is required to route spawn')
  }

  if (fresh && targetAgent) {
    const label = `route anchor ${targetAgent.id || targetAgent.friendly_name || 'agent'}`
    const addr = knownAddress(targetAgent)
    if (addr.machine_id && addr.env_name) {
      return {
        ...requireConnected(addr.machine_id, daemonConnections, label, onDaemonMissing, addr.env_name),
        source: 'route-agent-machine',
      }
    }
    const sole = soleConnectedDaemon(daemonConnections)
    if (sole) {
      return {
        ...requireConnected(sole.machine_id, daemonConnections, `${label} (no recorded address → sole daemon)`, onDaemonMissing, sole.env_name),
        source: 'route-agent-machine-defaulted',
      }
    }
    return {
      ...requireConnected(targetAgent.machine_id, daemonConnections, label, onDaemonMissing, targetAgent.env_name),
      source: 'route-agent-machine',
    }
  }

  if (!fresh) {
    const inferred = documentedDefaultMachine(caller, daemonConnections)
    return {
      ...requireConnectedRoute(inferred, daemonConnections, `caller ${caller?.id || 'identity'} default spawn machine`, onDaemonMissing),
      source: inferred.source,
    }
  }

  const configured = await getConfiguredSpawnMachine(fleetStore, caller)
  if (configured) {
    const configuredRoute = splitDaemonKey(configured)
    const route = requireConnectedRoute(configuredRoute, daemonConnections, `caller ${caller.id} configured spawn machine`, onDaemonMissing)
    await normalizeConfiguredSpawnMachine(fleetStore, caller, configured, route)
    return {
      ...route,
      source: 'caller-configured-spawn-machine',
    }
  }

  const inferred = documentedDefaultMachine(caller, daemonConnections)
  return {
    ...requireConnectedRoute(inferred, daemonConnections, `caller ${caller?.id || 'identity'} default spawn machine`, onDaemonMissing),
    source: inferred.source,
  }
}
