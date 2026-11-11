// Liveness for a cloud seat, from the one process evidence the server holds.
//
// A local agent's awake/hibernating comes from its daemon, which watches the
// process. A Claude cloud session has no daemon: its machine is helloless, so
// nothing ever reported it alive, and a cloud agent making MCP calls showed as
// hibernating (app-qc-reviewer, 2026-11-11). What the server does see is the
// session's own MCP process holding a fleet socket logged in as the seat, and
// that socket lives exactly as long as the session's process. So, as with a
// human's browser connections: the first socket marks the seat alive, and the
// last one closing marks it not alive -- after a grace, because the MCP client
// reconnects on a transport blip and a blip is not the session ending.
export const CLOUD_SEAT_RECONNECT_GRACE_MS = 60_000

export function createCloudSeatPresence({
  onAlive = () => {},
  onGone = () => {},
  graceMs = CLOUD_SEAT_RECONNECT_GRACE_MS,
  now = Date.now,
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  const socketsBySeat = new Map()
  const pendingGone = new Map()

  function attach(ws, agentId) {
    if (!ws || !agentId) throw new Error('cloud seat presence attach requires websocket and agent id')
    if (ws._tldaCloudSeatId === agentId) return false
    detach(ws)
    let sockets = socketsBySeat.get(agentId)
    const wasAbsent = !sockets
    if (!sockets) socketsBySeat.set(agentId, sockets = new Set())
    sockets.add(ws)
    ws._tldaCloudSeatId = agentId
    const reconnected = pendingGone.has(agentId)
    if (reconnected) { cancel(pendingGone.get(agentId)); pendingGone.delete(agentId) }
    if (wasAbsent && !reconnected) onAlive(agentId, now())
    return wasAbsent
  }

  function detach(ws) {
    const agentId = ws?._tldaCloudSeatId || null
    if (!agentId) return false
    ws._tldaCloudSeatId = null
    const sockets = socketsBySeat.get(agentId)
    if (!sockets?.delete(ws) || sockets.size > 0) return false
    socketsBySeat.delete(agentId)
    const closedAt = now()
    const timer = schedule(() => {
      pendingGone.delete(agentId)
      onGone(agentId, closedAt)
    }, graceMs)
    timer?.unref?.()
    pendingGone.set(agentId, timer)
    return true
  }

  return { attach, detach, connectionCount: agentId => socketsBySeat.get(agentId)?.size || 0 }
}
