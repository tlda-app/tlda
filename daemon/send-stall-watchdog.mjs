// Send-stall watchdog: recycle a daemon socket whose upload direction has
// gone silent while outbound work is pending.
//
// Observed 2026-10-08 on testing: the daemon→server direction stalled ~14 min
// on a live socket (admit request :30 sent 05:32:31, server recorded 05:46:46;
// ~0 transport acks 05:33–05:46) while pings and server→daemon rpcs still
// arrived. Nothing detected it: `ws.send` never reports backpressure, the
// ResilientWS heartbeat never reconnects, and DIRECT rpcs have no redelivery —
// so the stall sat until the path healed itself and every 15 s admit deadline
// in the window burned.
//
// The trigger is upload drought, not silence: no transport ack AND no matched
// rpc reply for longer than droughtMs while outbound work is pending (durable
// inflight, awaiting rpc replies, or bytes in the socket buffer). Anything
// recently acknowledged or answered proves the direction is flowing. Idle
// silence with nothing pending is healthy and never fires, and a disconnected
// socket belongs to ResilientWS, never to this watchdog.
//
// Recovery is the existing reconnect path (`_rws.reconnect()` at the call
// site): fresh TCP state plus durable re-offer clears a wedge at any layer
// below the app, which is where this stall lives. At most one recycle per
// cooldown window, so a failed recovery cannot reconnect-storm.
export function createSendStallWatchdog({
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  getState,
  recycle,
  log = () => {},
  // One full durable unanswered cycle (120 s) plus margin. Above the worst
  // drain sample measured (ack flight p90 93 s, max 115 s); the observed
  // stall ran 13+ min, so this trips ~10 min earlier.
  droughtMs = 180_000,
  // Detection latency is at most droughtMs + tickMs. Unref'd: diagnostics
  // must never hold the process alive.
  tickMs = 15_000,
  cooldownMs = droughtMs,
} = {}) {
  if (typeof getState !== 'function') throw new Error('createSendStallWatchdog requires getState')
  if (typeof recycle !== 'function') throw new Error('createSendStallWatchdog requires recycle')
  const startedAt = now()
  let lastIdleAt = null
  let lastRecycleAt = null
  let timer = null

  const sinceOrNull = (at) => (at == null ? null : Math.max(0, now() - at))

  // The automatic-hibernation boundary reads the same facts as recovery.
  // Quiet with no outbound work is healthy; silence alone is not a stall.
  function inspect() {
    let state
    try { state = getState() } catch (error) {
      return { usable: false, reason: 'transport-unknown', observedAtMs: now(), error: error.message }
    }
    if (!state || state.connected !== true) return { usable: false, reason: 'transport-disconnected', observedAtMs: now() }
    if (![state.inflight, state.pendingRpcs, state.bufferedAmount].every(value => Number.isFinite(value) && value >= 0)) {
      return { usable: false, reason: 'transport-unknown', observedAtMs: now() }
    }
    const pending = (state.inflight || 0) > 0 || (state.pendingRpcs || 0) > 0 || (state.bufferedAmount || 0) > 0
    const baseline = Math.max(
      state.lastAckAt ?? Number.NEGATIVE_INFINITY,
      state.lastMatchedReplyAt ?? Number.NEGATIVE_INFINITY,
      lastIdleAt ?? Number.NEGATIVE_INFINITY,
      startedAt,
    )
    const drought = now() - baseline
    return {
      usable: !pending || drought <= droughtMs,
      reason: pending && drought > droughtMs ? 'transport-send-stalled' : 'transport-usable',
      observedAtMs: now(),
      pending,
      droughtMs: drought,
    }
  }

  function tick() {
    try {
      const state = getState()
      if (!state || state.connected !== true) {
        lastIdleAt = now()
        return
      }
      const pending = (state.inflight || 0) > 0
        || (state.pendingRpcs || 0) > 0
        || (state.bufferedAmount || 0) > 0
      if (!pending) {
        lastIdleAt = now()
        return
      }
      const health = inspect()
      if (health.usable || health.reason !== 'transport-send-stalled') return
      if (lastRecycleAt != null && now() - lastRecycleAt < cooldownMs) return
      lastRecycleAt = now()
      const sinceAckMs = sinceOrNull(state.lastAckAt) ?? 'never'
      const sinceReplyMs = sinceOrNull(state.lastMatchedReplyAt) ?? 'never'
      const sinceInboundMs = sinceOrNull(state.lastInboundAt) ?? 'never'
      log(`send stall: no ack or matched reply for ${health.droughtMs}ms with outbound pending `
        + `(inflight=${state.inflight || 0} pendingRpcs=${state.pendingRpcs || 0} `
        + `bufferedAmount=${state.bufferedAmount || 0} sinceAckMs=${sinceAckMs} `
        + `sinceReplyMs=${sinceReplyMs} sinceInboundMs=${sinceInboundMs}) — recycling the daemon socket`)
      recycle()
    } catch (error) {
      // Diagnostics must never crash the daemon: a throwing state probe is a
      // bug in the instrumentation, not in the transport it watches.
      log(`send-stall watchdog tick failed: ${error?.message || error}`)
    }
  }

  return {
    start() {
      if (timer) return
      timer = setIntervalFn(tick, tickMs)
      timer?.unref?.()
    },
    stop() {
      if (!timer) return
      clearIntervalFn(timer)
      timer = null
    },
    tick,
    inspect,
  }
}
