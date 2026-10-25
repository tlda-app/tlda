// Fetches, on demand, the agents a panel shows but the tab does not hold, so
// their names resolve. A fresh page holds only its first roster pages, and an
// agents-delta no longer adds hibernating agents the tab never loaded, so an
// inbox partner or a chat sender can be unknown to the tab. IDs gathered within
// `delayMs` go out together, `chunk` per request; an ID is asked for once, and
// again only if its request failed.
export function createHeldAgentLookup({ isHeld, fetchAgents, apply, delayMs = 50, chunk = 100, schedule = setTimeout }) {
  const pending = new Set()
  const asked = new Set()
  let timer = null

  async function flush() {
    timer = null
    const ids = [...pending]
    pending.clear()
    for (let i = 0; i < ids.length; i += chunk) {
      const batch = ids.slice(i, i + chunk)
      let agents
      try {
        agents = await fetchAgents(batch)
      } catch {
        for (const id of batch) asked.delete(id)
        continue
      }
      if (agents?.length) apply(agents)
    }
  }

  return function ensureHeld(ids) {
    for (const id of ids || []) {
      if (typeof id !== 'string' || !id.startsWith('fleet:')) continue
      if (asked.has(id) || isHeld(id)) continue
      asked.add(id)
      pending.add(id)
    }
    if (pending.size && !timer) timer = schedule(flush, delayMs)
  }
}
