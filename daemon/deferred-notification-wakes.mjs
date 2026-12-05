// Deferred notification wakes.
//
// A notification to an agent with no reader asks this machine for a wake
// (daemon/notification-symptom-action.mjs). At a full agent cap that wake is
// refused, and a refused wake used to be the end of it: nothing started the
// agent when a slot freed, so its mail waited for some later notification to
// arrive while a slot happened to be free. Here a refused notification wake is
// kept and served when a slot frees. Only notification wakes are deferred; a
// mint, an explicit wake or a spawn is still declined, not deferred.
//
// The lifecycle:
//   created  when a notification wake is refused at the cap; one per agent
//   served   oldest first, one per free slot, when a census finds slots free
//   dropped  when the agent runs by other means (another wake of it, or its
//            session seen alive, which is also how its mail gets read), when
//            the notice is older than the wake age limit, when its wake fails
//            for any reason but the cap (a retired or dead agent), or when the
//            daemon restarts (kept in memory only; the next notification
//            defers again)
// Each step is logged with its reason.
export const DEFERRED_WAKE_CAUSE = 'deferred notification wake'

export function createDeferredNotificationWakes({
  census,
  wake,
  sessionOf = () => null,
  maxAgeMs = () => null,
  now = Date.now,
  log = () => {},
}) {
  const pending = new Map() // agent id -> { deferredAt, observedAt }, in insertion (oldest-first) order
  let serving = false

  function drop(agentId, reason) {
    if (!pending.delete(agentId)) return false
    log(`deferred notification wake dropped: agent=${agentId} reason=${reason}`)
    return true
  }

  function stale(entry) {
    const limit = maxAgeMs()
    if (!limit) return false
    const seen = Date.parse(entry.observedAt || '') || entry.deferredAt
    return now() - seen > limit
  }

  return {
    has: agentId => pending.has(agentId),
    size: () => pending.size,
    entries: () => [...pending.entries()].map(([agentId, entry]) => ({ agentId, ...entry })),

    defer(agentId, { observedAt = null, awake = null, cap = null } = {}) {
      if (!agentId || pending.has(agentId)) return false
      pending.set(agentId, { deferredAt: now(), observedAt })
      log(`deferred notification wake created: agent=${agentId} awake=${awake ?? '?'} cap=${cap ?? '?'} queued=${pending.size}`)
      return true
    },

    // Another wake of the agent ran: the deferred one is no longer needed.
    noteWoken(agentId, cause) {
      if (cause === DEFERRED_WAKE_CAUSE) return
      drop(agentId, `woken another way (${cause})`)
    },

    drop,

    // One census, then serve what it allows. Runs only with something pending.
    async serve() {
      if (!pending.size || serving) return { served: 0 }
      serving = true
      try {
        const state = await census()
        if (!state?.probed) return { served: 0 }
        const alive = new Set(state.names || [])
        for (const [agentId, entry] of [...pending]) {
          const session = sessionOf(agentId)
          if (session && alive.has(session)) drop(agentId, `running (session ${session} alive)`)
          else if (stale(entry)) drop(agentId, `stale (notice older than ${Math.round(maxAgeMs() / 60000)}m)`)
        }
        let free = state.cap === null || state.cap === undefined ? Infinity : state.cap - state.awake
        let served = 0
        for (const [agentId, entry] of [...pending]) {
          if (free <= 0) break
          pending.delete(agentId)
          try {
            const result = await wake(agentId)
            served++
            free--
            log(`deferred notification wake served: agent=${agentId} waited=${Math.round((now() - entry.deferredAt) / 1000)}s`
              + (result?.alreadyAlive ? ' (already running)' : ''))
          } catch (error) {
            if (error?.code === 'cap-refused') {
              // Another launch took the slot first: keep its place at the front.
              const rest = [...pending]
              pending.clear()
              pending.set(agentId, entry)
              for (const [id, e] of rest) pending.set(id, e)
              log(`deferred notification wake kept: agent=${agentId} reason=the freed slot was taken first`)
              break
            }
            log(`deferred notification wake dropped: agent=${agentId} reason=wake failed: ${error?.message || error}`)
          }
        }
        return { served }
      } finally {
        serving = false
      }
    },
  }
}
