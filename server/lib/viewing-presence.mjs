// What each open browser connection reports it is viewing. A person with two
// tabs open has two contexts, and neither tab's report or close speaks for the
// other: one map keyed by person let a second tab's heartbeat overwrite the
// first tab's document, and its close erase it, so a build the person was
// watching flipped to background priority every few seconds.
//
// Keyed by connection, dropped when the connection closes. A person's
// "current" view (presence line, viewer(), /api/fleet/viewing) is the most
// recent report among their open connections.
export function createViewingPresence({ now = Date.now } = {}) {
  const byConnection = new Map() // connection → { agent, context }

  function report(connection, agent, context) {
    byConnection.set(connection, { agent, context: { ...context, updatedAt: now() } })
  }

  function drop(connection) {
    return byConnection.delete(connection)
  }

  function latestByAgent() {
    const latest = new Map()
    for (const { agent, context } of byConnection.values()) {
      const prior = latest.get(agent)
      if (!prior || context.updatedAt >= prior.updatedAt) latest.set(agent, context)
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
