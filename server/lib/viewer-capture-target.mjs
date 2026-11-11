// Which browser takes a viewer deck capture.
//
// An open socket is not a viewer that will answer. A laptop that sleeps keeps
// its socket open on the server until the heartbeat misses its pongs, about a
// minute later, and a capture sent there waited out its whole timeout before
// falling back (2026-11-11 11:24Z, conditioning-nov12, Skip's laptop asleep).
// So the candidate connections are pinged first, all at once, and the first
// in order that answers takes the capture. A sleeping machine does not answer
// a websocket ping; a browser tab, even in the background, does, since the
// pong comes from the browser itself and not from the page.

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
 * Pings every connection of the given humans together and returns the first,
 * in the order the humans are given, that answered: { humanId, ws }, or nulls.
 * `silent` lists each connection that did not answer, with what the server
 * knows of it; `candidates` counts the connections pinged.
 */
export async function firstAnsweringViewer(humanIds, connectionsFor, { ping = answersPing, now = Date.now } = {}) {
  const candidates = humanIds.flatMap(humanId => connectionsFor(humanId).map(ws => ({ humanId, ws })))
  const answered = await Promise.all(candidates.map(({ ws }) => ping(ws)))
  const chosen = candidates.find((_, i) => answered[i]) || null
  const silent = candidates.filter((_, i) => !answered[i]).map(({ humanId, ws }) => ({
    humanId,
    session: ws._wsSessionId || null,
    lastPongAgoMs: ws._wsLastPongAt ? now() - ws._wsLastPongAt : null,
  }))
  return { humanId: chosen?.humanId || null, ws: chosen?.ws || null, silent, candidates: candidates.length }
}

/** The connection opened most recently, or null. */
export function mostRecentConnection(sockets) {
  return sockets.reduce((latest, ws) => (!latest || (ws._wsConnectedAt || 0) > (latest._wsConnectedAt || 0) ? ws : latest), null)
}

/** "skip (browser session s1, last pong 47 s ago), …" for a failure message. */
export function describeSilent(silent, nameOf = id => id) {
  return silent.map(({ humanId, session, lastPongAgoMs }) => `${nameOf(humanId)} (browser session ${session || 'unknown'}, last pong ${lastPongAgoMs == null ? 'never' : `${Math.round(lastPongAgoMs / 1000)} s ago`})`).join(', ')
}
