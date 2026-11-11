// Which browser takes a viewer deck capture.
//
// An open socket is not a viewer that will answer. A laptop that sleeps keeps
// its socket open on the server until the heartbeat misses its pongs, about a
// minute later, and a capture sent there waited out its whole timeout before
// falling back (2026-11-11 11:24Z, conditioning-nov12, Skip's laptop asleep).
// So each candidate connection is pinged first and takes the capture only if
// it answers: a sleeping machine does not answer a websocket ping, and a
// browser tab, even in the background, does.

export const VIEWER_PING_WAIT_MS = 3_000

/** Resolves true when the socket answers a ping within `waitMs`. */
export function answersPing(ws, waitMs = VIEWER_PING_WAIT_MS) {
  return new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.off?.('pong', onPong)
      resolve(value)
    }
    const onPong = () => finish(true)
    const timer = setTimeout(() => finish(false), waitMs)
    ws.on('pong', onPong)
    try { ws.ping() } catch { finish(false) }
  })
}

/**
 * The first connection, in the order the humans are given, that answers a
 * ping: { humanId, ws }, or null with what each candidate did.
 */
export async function firstAnsweringViewer(humanIds, connectionsFor, { ping = answersPing } = {}) {
  const silent = []
  for (const humanId of humanIds) {
    for (const ws of connectionsFor(humanId)) {
      if (await ping(ws)) return { humanId, ws, silent }
      silent.push(humanId)
    }
  }
  return { humanId: null, ws: null, silent }
}
