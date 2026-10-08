// The chain must name the frame it is stuck on. On 2026-10-08 the daemon-ws
// chain answered nothing for 15 minutes and the server log could not say which
// frame it was processing — every diagnostic fires on completion, and the
// stuck frame never completes. The stall watch reports the in-flight frame
// (type, id, age) once it exceeds the threshold and again every interval,
// observation only: it never answers, reorders, or skips the frame.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDaemonWsControlPlane } from './daemon-ws-control-plane.mjs'

test('a frame that outlasts the threshold is reported with its identity and age until it settles', async () => {
  const stalls = []
  const plane = createDaemonWsControlPlane({
    daemonConnections: new Map(),
    serverDaemonOutboxInflight: new Map(),
    fleetStore: {
      daemonOutboxWasProcessed: async () => false,
      markDaemonOutboxProcessed: async () => {},
      serverDaemonOutboxAck: async () => {},
    },
    onStalledFrame: stall => stalls.push(stall),
    stallWarnAfterMs: 25,
    stallWarnEveryMs: 30,
  })
  const ws = { readyState: 1, send: () => {} }

  const result = await plane.handleDaemonOutboxEnvelope(
    ws,
    { type: 'activity-event', __daemon_outbox_id: 'D-stuck' },
    async () => { await new Promise(resolve => setTimeout(resolve, 120)) },
    {},
  )

  assert.equal(result.kind, 'processed', 'the watch must not change the outcome')
  assert.ok(stalls.length >= 2, `expected repeated reports during a 120ms stall, got ${stalls.length}`)
  assert.deepEqual(stalls.map(s => s.count), stalls.map((_, i) => i + 1), 'reports count up from 1')
  for (const stall of stalls) {
    assert.equal(stall.type, 'activity-event')
    assert.equal(stall.outboxId, 'D-stuck')
    assert.ok(stall.elapsedMs >= 0, 'each report carries the frame age')
  }
  assert.ok(stalls[1].elapsedMs > stalls[0].elapsedMs, 'age grows across reports')

  const settled = stalls.length
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(stalls.length, settled, 'no reports once the envelope settles')
})
