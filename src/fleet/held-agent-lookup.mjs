// Fetches, on demand, the agents a panel shows but the tab does not hold, so
// their names resolve. A fresh page holds only its first roster pages, and an
// agents-delta no longer adds hibernating agents the tab never loaded, so an
// inbox partner or a chat sender can be unknown to the tab. IDs gathered within
// `delayMs` go out together, `chunk` per request. An ID is asked for while it is
// not held and no request for it is pending or out; once answered it is simply
// held, so if it later leaves the store it is asked for again. An ID the server
// does not know is not asked again until reset().
//
// A failed request is retried after each of `backoffMs`, then the ID waits for
// reset() (called on reconnect and on a full agent reset). A lookup answer is
// older than anything the websocket says about the same agent while the request
// is out, so it is
// applied only to agents the tab still does not hold, never to one the socket
// changed or removed meanwhile; a changed one is looked up again.
export function createHeldAgentLookup({
  isHeld,
  fetchAgents,
  apply,
  delayMs = 50,
  chunk = 100,
  backoffMs = [2000, 10000, 30000],
  schedule = setTimeout,
}) {
  const pending = new Set()
  const asked = new Set()
  const unknown = new Set()
  const attempts = new Map()
  const stopped = new Set()
  const outstanding = new Set()
  const changedMeanwhile = new Set()
  const removedMeanwhile = new Set()
  // reset() replaces what the tab holds, so an answer to a request sent before
  // it describes a store that no longer exists.
  let epoch = 0
  let timer = null

  function arm() {
    if (pending.size && !timer) timer = schedule(flush, delayMs)
  }

  function failed(ids) {
    for (const id of ids) {
      const n = (attempts.get(id) || 0) + 1
      attempts.set(id, n)
      if (n > backoffMs.length) {
        stopped.add(id)
        continue
      }
      schedule(() => {
        pending.add(id)
        arm()
      }, backoffMs[n - 1])
    }
  }

  async function flush() {
    timer = null
    const ids = [...pending]
    pending.clear()
    for (let i = 0; i < ids.length; i += chunk) {
      const batch = ids.slice(i, i + chunk)
      for (const id of batch) outstanding.add(id)
      const sentIn = epoch
      let agents
      try {
        agents = await fetchAgents(batch)
      } catch {
        for (const id of batch) outstanding.delete(id)
        failed(batch)
        continue
      }
      if (sentIn !== epoch) {
        // Sent before a reset: drop the answer, and ask again in this epoch for
        // whatever the tab still does not hold.
        for (const id of batch) {
          const removed = removedMeanwhile.has(id)
          outstanding.delete(id)
          changedMeanwhile.delete(id)
          removedMeanwhile.delete(id)
          // A removal the socket reported meanwhile still stands: not refetched.
          if (removed || isHeld(id)) asked.delete(id)
          else pending.add(id)
        }
        continue
      }
      const fresh = []
      const answered = new Set()
      for (const row of agents || []) {
        if (!row?.id) continue
        answered.add(row.id)
        if (removedMeanwhile.has(row.id)) continue
        if (changedMeanwhile.has(row.id)) {
          pending.add(row.id)
          continue
        }
        if (!isHeld(row.id)) fresh.push(row)
      }
      for (const id of batch) {
        outstanding.delete(id)
        attempts.delete(id)
        changedMeanwhile.delete(id)
        removedMeanwhile.delete(id)
        if (pending.has(id)) continue          // changed meanwhile: asked again
        asked.delete(id)
        if (!answered.has(id)) unknown.add(id)
      }
      if (fresh.length) apply(fresh)
    }
    arm()
  }

  function ensureHeld(ids) {
    for (const id of ids || []) {
      if (typeof id !== 'string' || !id.startsWith('fleet:')) continue
      if (asked.has(id) || unknown.has(id) || isHeld(id)) continue
      asked.add(id)
      pending.add(id)
    }
    arm()
  }

  // What the websocket just said about agents: newer than any lookup still out.
  // A request not yet sent will read the current state anyway; only one already
  // out can be overtaken.
  ensureHeld.noteDelta = (changedIds, removedIds) => {
    for (const id of changedIds || []) {
      if (outstanding.has(id)) changedMeanwhile.add(id)
    }
    for (const id of removedIds || []) {
      if (outstanding.has(id)) removedMeanwhile.add(id)
      else if (pending.delete(id)) asked.delete(id)
    }
  }

  // On reconnect or a full agent reset: ask again for the IDs whose retries ran
  // out, and forget which IDs the server did not know.
  ensureHeld.reset = () => {
    epoch += 1
    unknown.clear()
    for (const id of stopped) {
      attempts.delete(id)
      pending.add(id)
    }
    stopped.clear()
    arm()
  }

  return ensureHeld
}
