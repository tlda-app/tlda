// Fetches held rows again when their daemon comes back up. A row fetched over
// HTTP while its daemon was down carries the outage in place of the agent's own
// health, and nothing resends it.
//
// Each recovery of a daemon starts a new generation for it. A response is
// applied only while its generation is still the latest for that daemon, so a
// cycle overtaken by a later down and up cannot write its older rows over the
// later cycle's; and only to a row no delta has replaced since the request
// went out. A requested agent the lookup does not return, or a chunk that fails,
// leaves its row unverified, and the condition names how many.
import { heldIdsOnDaemons } from './daemon-capabilities.mjs'

export function createRecoveryRefresher({ getAgents, fetchChunk, apply, setCondition, clearCondition, chunkSize = 200 }) {
  const generation = new Map()
  return async function refreshHeldRowsOnDaemons(daemonKeys) {
    const mine = new Map(daemonKeys.map(key => [key, (generation.get(key) || 0) + 1]))
    for (const [key, gen] of mine) generation.set(key, gen)
    const isLatest = key => mine.has(key) && generation.get(key) === mine.get(key)

    const agents = getAgents()
    const ids = heldIdsOnDaemons(agents, daemonKeys)
    const baseline = new Map(agents.filter(a => ids.includes(a.id)).map(a => [a.id, a]))
    const unverified = []
    let lastError = null
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize)
      let rows
      try {
        rows = await fetchChunk(chunk)
      } catch (e) {
        // Recovered here, not rethrown: the other chunks still go, and the rows
        // this chunk could not refresh are counted in the condition.
        unverified.push(...chunk)
        lastError = e?.message || String(e)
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
      for (const id of chunk) if (!returned.has(id)) unverified.push(id)
      if (fresh.length) apply(fresh)
    }
    // A later recovery of any of these daemons owns the condition now.
    if (![...mine.keys()].some(isLatest)) return
    if (unverified.length) {
      setCondition(`Agent health may still show ${daemonKeys.join(', ')} as down for ${unverified.length} agent${unverified.length === 1 ? '' : 's'}: the refetch after its reconnect ${lastError ? `failed (${lastError})` : 'did not return them'}`)
    } else {
      clearCondition()
    }
  }
}
