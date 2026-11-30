// What each open browser connection reports it is viewing. A person with two
// tabs open has two contexts, and neither tab's report or close speaks for the
// other: one map keyed by person let a second tab's heartbeat overwrite the
// first tab's document, and its close erase it, so a build the person was
// watching flipped to background priority every few seconds.
//
// Keyed by connection, dropped when the connection closes. A person's
// "current" view (presence line, viewer(), /api/fleet/viewing) is the tab with
// the newest input among their open connections; a tab that reports no input,
// or ties, is compared by its newest report. Ranking by report time alone let a
// quiet tab that reported last stand in for the tab being used, so the person
// read as idle for days while typing in another. `lastInputAtAny` is the
// newest input across all of the person's tabs, whichever tab is the view.
export function createViewingPresence({ now = Date.now } = {}) {
  const byConnection = new Map() // connection → { agent, context }

  function report(connection, agent, context) {
    byConnection.set(connection, { agent, context: { ...context, updatedAt: now() } })
  }

  function drop(connection) {
    return byConnection.delete(connection)
  }

  const inputAt = context => (Number.isFinite(context.lastInputAt) ? context.lastInputAt : -Infinity)

  function latestByAgent() {
    const latest = new Map()
    const newestInput = new Map()
    for (const { agent, context } of byConnection.values()) {
      const at = inputAt(context)
      if (at > (newestInput.get(agent) ?? -Infinity)) newestInput.set(agent, at)
      const prior = latest.get(agent)
      if (!prior || at > inputAt(prior) || (at === inputAt(prior) && context.updatedAt >= prior.updatedAt)) latest.set(agent, context)
    }
    for (const [agent, context] of latest) {
      const any = newestInput.get(agent)
      if (any > -Infinity) latest.set(agent, { ...context, lastInputAtAny: any })
    }
    return latest
  }

  return {
    report,
    drop,
    latestFor: agent => latestByAgent().get(agent) || null,
    latestByAgent,
    // Every open connection's context, in the [key, context] shape
    // isViewedFromViewing reads.
    connectionContexts: () => [...byConnection].map(([connection, { context }]) => [connection, context]),
  }
}
