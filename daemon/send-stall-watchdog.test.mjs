import test from 'node:test'
import assert from 'node:assert/strict'

// Red-before/green-after for the send-stall watchdog: on 2026-10-08 the
// daemon→server direction stalled ~14 min on a live socket (request :30 sent
// 05:32:31, server recorded 05:46:46) with ~0 acks, while pings and mint rpcs
// still arrived. Nothing detected it: ws.send never reports backpressure and
// the heartbeat never reconnects. The watchdog recycles the socket when
// upload acknowledgements stop while outbound work is pending.
import { createSendStallWatchdog } from './send-stall-watchdog.mjs'

function harness({ state = {}, droughtMs = 180_000, tickMs = 15_000 } = {}) {
  let nowMs = 1_000_000
  const calls = { recycles: 0, logs: [] }
  const current = {
    connected: true,
    inflight: 0,
    pendingRpcs: 0,
    bufferedAmount: 0,
    lastAckAt: null,
    lastMatchedReplyAt: null,
    lastInboundAt: null,
    ...state,
  }
  const timers = []
  const watchdog = createSendStallWatchdog({
    now: () => nowMs,
    setIntervalFn: (fn) => { timers.push(fn); return timers.length },
    clearIntervalFn: () => {},
    getState: () => ({ ...current }),
    recycle: () => { calls.recycles += 1 },
    log: (message) => calls.logs.push(message),
    droughtMs,
    tickMs,
  })
  watchdog.start()
  return {
    calls,
    current,
    tick() { timers.forEach((fn) => fn()) },
    advance(ms) { nowMs += ms },
  }
}

test('simulated drought: ack stall with pending outbound recycles the socket, once per window', () => {
  const h = harness({
    state: { inflight: 100, pendingRpcs: 2, bufferedAmount: 4_000_000, lastAckAt: 1_000_000, lastInboundAt: 1_000_000 },
  })
  h.tick()
  assert.equal(h.calls.recycles, 0, 'no recycle before the drought threshold')
  h.advance(179_000)
  h.tick()
  assert.equal(h.calls.recycles, 0, 'still no recycle just under the threshold')
  // Download stays alive the whole time (pings arrive); only upload acks stop.
  h.current.lastInboundAt = 1_000_000 + 179_000
  h.advance(2_000)
  h.tick()
  assert.equal(h.calls.recycles, 1, 'drought past threshold with pending outbound must recycle')
  assert.match(
    h.calls.logs.join('\n'),
    /bufferedAmount=4000000/,
    'the trigger line must carry the socket buffer depth',
  )
  assert.match(
    h.calls.logs.join('\n'),
    /sinceAckMs=18\d000/,
    'the trigger line must carry the ack drought duration',
  )
  h.advance(15_000)
  h.tick()
  assert.equal(h.calls.recycles, 1, 'cooldown: no second recycle inside the same window')
})

test('no flap: flowing acks, idle silence, and disconnected sockets never recycle', () => {
  // Acks flowing: drought never accumulates.
  const flowing = harness({ state: { inflight: 40, lastAckAt: 1_000_000 } })
  for (let i = 0; i < 20; i += 1) {
    flowing.advance(30_000)
    flowing.current.lastAckAt = 1_000_000 + (i + 1) * 30_000
    flowing.tick()
  }
  assert.equal(flowing.calls.recycles, 0, 'flowing acks must never recycle')

  // Idle silence: ancient timestamps but nothing outbound pending.
  const idle = harness({ state: { lastAckAt: 0, lastInboundAt: 0 } })
  idle.advance(10 * 180_000)
  idle.tick()
  assert.equal(idle.calls.recycles, 0, 'idle silence with nothing pending must never recycle')

  // Disconnected: ResilientWS owns reconnect; the watchdog stays out.
  const down = harness({ state: { connected: false, inflight: 100, lastAckAt: 0 } })
  down.advance(10 * 180_000)
  down.tick()
  assert.equal(down.calls.recycles, 0, 'a disconnected socket must never trigger a recycle')
})
