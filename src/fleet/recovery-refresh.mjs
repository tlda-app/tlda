// Fetches held rows again when their daemon comes back up. A row fetched over
// HTTP while its daemon was down carries the outage in place of the agent's own
// health, and nothing resends it.
//
// Each recovery of a daemon starts a new generation for it. A response is
// applied only while its generation is still the latest for that daemon, so a
// cycle overtaken by a later down and up cannot write its older rows over the
// later cycle's; and only to a row no delta has replaced since the request
// went out. A requested agent the lookup does not return, or a chunk that fails,
// leaves its row unverified. Unverified agents are kept per daemon, replaced by
// that daemon's latest cycle, and the condition stays up while any daemon has
// some, naming each.
import { heldIdsOnDaemons } from './daemon-capabilities.mjs'

export function createRecoveryRefresher({ getAgents, fetchChunk, apply, setCondition, clearCondition, chunkSize = 200 }) {
  const generation = new Map()
  const unresolved = new Map() // daemon key -> { count, reason }
  function showUnresolved() {
    if (!unresolved.size) { clearCondition(); return }
    const parts = [...unresolved].map(([key, { count, reason }]) => `${key}: ${count} agent${count === 1 ? '' : 's'} (${reason})`)
    setCondition(`Agent health may still show a daemon as down after its reconnect: ${parts.join('; ')}`)
  }
  return async function refreshHeldRowsOnDaemons(daemonKeys) {
    const mine = new Map(daemonKeys.map(key => [key, (generation.get(key) || 0) + 1]))
    for (const [key, gen] of mine) generation.set(key, gen)
    const isLatest = key => mine.has(key) && generation.get(key) === mine.get(key)

    const agents = getAgents()
    const ids = heldIdsOnDaemons(agents, daemonKeys)
    const baseline = new Map(agents.filter(a => ids.includes(a.id)).map(a => [a.id, a]))
    const unverified = new Map() // agent id -> reason
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize)
      let rows
      try {
        rows = await fetchChunk(chunk)
      } catch (e) {
        // Recovered here, not rethrown: the other chunks still go, and the rows
        // this chunk could not refresh are counted in the condition.
        for (const id of chunk) unverified.set(id, `refetch failed: ${e?.message || String(e)}`)
        continue
      }
      const current = new Map(getAgents().map(a => [a.id, a]))
      const returned = new Set()
      const fresh = []
      for (const row of rows || []) {
        if (!row?.id || !baseline.has(row.id)) continue
        returned.add(row.id)
        const held = baseline.get(row.id)
        if (!isLatest(held.route_daemon_key)) continue
        if (current.get(row.id) !== held) continue
        fresh.push(row)
      }
      for (const id of chunk) if (!returned.has(id)) unverified.set(id, 'not returned by the refetch')
      if (fresh.length) apply(fresh)
    }
    // Each daemon whose latest cycle this is replaces its own entry; a daemon a
    // later recovery has overtaken is left to that recovery.
    let owned = false
    for (const key of mine.keys()) {
      if (!isLatest(key)) continue
      owned = true
      const mineUnverified = [...unverified].filter(([id]) => baseline.get(id)?.route_daemon_key === key)
      if (mineUnverified.length) unresolved.set(key, { count: mineUnverified.length, reason: mineUnverified[mineUnverified.length - 1][1] })
      else unresolved.delete(key)
    }
    if (owned) showUnresolved()
  }
}
