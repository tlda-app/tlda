// Whether the daemon's link to the server is making progress, for the
// automatic-hibernation hold (daemon/terminal-rpc.mjs, guardAutomaticHibernation).
//
// A connected broker that acknowledges every publish is not enough: a PubAck
// says the broker stored a record, not that the server heard it. What says the
// server is hearing this daemon is an answer to a request it sent. So the link
// is stalled when requests are waiting for answers and none has been answered
// for longer than droughtMs. Quiet with nothing waiting is healthy; silence
// alone is never a stall. The rule and its numbers are the ones the send-stall
// watchdog applied to the WebSocket this link replaced.
export function createTransportProgress({
  link,
  pendingRequests,
  lastMatchedReplyAt,
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  droughtMs = 180_000,
  tickMs = 15_000,
} = {}) {
  if (typeof link?.inspect !== 'function') throw new Error('createTransportProgress requires the broker link')
  if (typeof pendingRequests !== 'function' || typeof lastMatchedReplyAt !== 'function') throw new Error('createTransportProgress requires the request counters')
  const startedAt = now()
  let lastIdleAt = null
  let timer = null

  function inspect() {
    const base = link.inspect()
    if (!base.usable) return base
    const pending = pendingRequests()
    if (!Number.isInteger(pending) || pending < 0) return { usable: false, reason: 'transport-unknown', observedAtMs: now(), pendingRequests: pending }
    if (pending === 0) {
      lastIdleAt = now()
      return { ...base, pendingRequests: 0 }
    }
    const baseline = Math.max(lastMatchedReplyAt() ?? Number.NEGATIVE_INFINITY, lastIdleAt ?? Number.NEGATIVE_INFINITY, startedAt)
    const drought = now() - baseline
    if (drought > droughtMs) return { usable: false, reason: 'transport-send-stalled', observedAtMs: now(), pendingRequests: pending, droughtMs: drought }
    return { ...base, pendingRequests: pending, droughtMs: drought }
  }

  return {
    inspect,
    // Observes idle moments between hold checks, so a request that has only
    // just started waiting is measured from then, not from the last answer.
    start() {
      if (timer) return
      timer = setIntervalFn(() => { try { inspect() } catch { /* the next check reports it */ } }, tickMs)
      timer?.unref?.()
    },
    stop() {
      if (timer) clearIntervalFn(timer)
      timer = null
    },
  }
}
