// Presence of an identity from its own open fleet sockets: present while at
// least one is open, absent once the last one closes. A person is here while a
// browser tab is open; a cloud session's agent is alive while its MCP process
// holds a socket, since nothing else on the server observes that process.
//
// `graceMs` holds an absence open for a reconnect: a client that drops and
// reconnects within it is never reported absent. 0 reports at once.
export function createIdentitySocketPresence({
  socketKey,
  onPresent = () => {},
  onAbsent = () => {},
  graceMs = 0,
  now = Date.now,
  schedule = setTimeout,
  cancel = clearTimeout,
} = {}) {
  if (!socketKey) throw new Error('identity socket presence requires the socket property it records the identity on')
  const socketsById = new Map()
  const pendingAbsence = new Map()

  function detach(ws, atMs = now()) {
    const id = ws?.[socketKey] || null
    if (!id) return false
    ws[socketKey] = null
    const sockets = socketsById.get(id)
    if (!sockets?.delete(ws) || sockets.size > 0) return false
    socketsById.delete(id)
    if (!graceMs) {
      onAbsent(id, atMs)
      return true
    }
    const timer = schedule(() => {
      pendingAbsence.delete(id)
      onAbsent(id, atMs)
    }, graceMs)
    timer?.unref?.()
    pendingAbsence.set(id, timer)
    return true
  }

  function attach(ws, id, atMs = now()) {
    if (!ws || !id) throw new Error('identity socket presence attach requires a websocket and an identity')
    if (ws[socketKey] === id && socketsById.get(id)?.has(ws)) return false
    detach(ws, atMs)
    let sockets = socketsById.get(id)
    const wasAbsent = !sockets
    if (!sockets) socketsById.set(id, sockets = new Set())
    sockets.add(ws)
    ws[socketKey] = id
    const reconnected = pendingAbsence.has(id)
    if (reconnected) { cancel(pendingAbsence.get(id)); pendingAbsence.delete(id) }
    if (wasAbsent && !reconnected) onPresent(id, atMs)
    return wasAbsent
  }

  return {
    attach,
    detach,
    hereIds: () => [...socketsById.keys()],
    connectionCount: id => socketsById.get(id)?.size || 0,
    connectionsFor: id => [...(socketsById.get(id) || [])].filter(ws => ws.readyState === 1),
  }
}
