import test from 'node:test'
import assert from 'node:assert/strict'
import { DaemonOutbox } from './outbox.mjs'
import { DaemonDeliveryRuntime } from './delivery-runtime.mjs'
import { createActivityDeliveryCounters } from '../shared/activity-delivery-counters.mjs'
import { DAEMON_TRANSPORT_TRACE_FIELD } from '../shared/daemon-delivery.mjs'

test('one fresh envelope is observed without changing durable payload, ACK, retry or later selection', t => {
  const now = Date.parse('2026-10-21T00:00:00Z')
  const outbox = new DaemonOutbox(':memory:', { clock: () => new Date(now).toISOString() })
  const counters = createActivityDeliveryCounters({ origin: 'test', recentLimit: 1 })
  const sent = []
  const runtime = new DaemonDeliveryRuntime({
    outbox, activityDeliveryCounters: counters, now: () => now,
    isConnected: () => true, isReady: () => true,
    inflightDeadlineMs: 120000, flushByteBudget: 1048576,
    send: (...args) => { sent.push(args); return true },
  })
  t.after(() => { runtime.dispose(); outbox.close() })
  outbox.enqueue({ type: 'activity-event', ts: new Date(now).toISOString(), operation_id: 'operation-control', input: 'private content' }, { id: 'selected' })
  runtime.flushDurable()
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0][0][DAEMON_TRANSPORT_TRACE_FIELD], { attempt: 1 })
  assert.equal(outbox.get('selected').payload[DAEMON_TRANSPORT_TRACE_FIELD], undefined)
  const observe = sent[0][1]
  for (const phase of ['sendCall', 'senderDispatch', 'socketWriteStart', 'socketWriteComplete']) {
    observe({ phase, atMs: now + 1, monoMs: 5, queuedFrames: 3, errorCode: phase === 'socketWriteComplete' ? 'EPIPE' : null })
  }
  runtime.flushDurable()
  assert.equal(sent.length, 1, 'a diagnostic write error does not offer a retry')
  assert.equal(outbox.get('selected').attempts, 1)
  assert.ok(outbox.get('selected'), 'a write completion is not an ACK')
  runtime.noteAckDecoded('selected')
  runtime.handleAck('selected')
  assert.equal(outbox.get('selected'), null)
  outbox.enqueue({ type: 'activity-event', ts: new Date(now).toISOString() }, { id: 'later' })
  runtime.flushDurable()
  assert.equal(sent.length, 2)
  assert.equal(sent[1].length, 1)
  assert.equal(sent[1][0][DAEMON_TRANSPORT_TRACE_FIELD], undefined, 'a healthy observation never rearms')
  for (let i = 0; i < 10; i++) counters.record('ordinary', { type: 'other' })
  const last = counters.snapshot().byStage.daemonTransport.lastTransport
  assert.equal(last.outboxId, 'selected')
  assert.ok(last.ackDecoded)
  assert.ok(last.ackHandled)
  assert.equal(last.socketWriteComplete.errorCode, 'EPIPE')
  assert.ok(!JSON.stringify(last).includes('private content'))
})

test('historical and old-source envelopes cannot consume the single observation', t => {
  const now = Date.parse('2026-10-21T00:00:00Z')
  const outbox = new DaemonOutbox(':memory:')
  const runtime = new DaemonDeliveryRuntime({
    outbox, activityDeliveryCounters: createActivityDeliveryCounters({ origin: 'test' }),
    now: () => now, isConnected: () => true, isReady: () => true,
    inflightDeadlineMs: 120000, flushByteBudget: 1048576, send: () => true,
  })
  t.after(() => { runtime.dispose(); outbox.close() })
  assert.equal(runtime.observeEnvelope({ id: 'old', type: 'activity-event', payload: { ts: new Date(now - 60000).toISOString() } }), null)
  assert.equal(runtime.observeEnvelope({ id: 'historical', type: 'activity-event', payload: { ts: new Date(now).toISOString(), historical: true } }), null)
  assert.equal(runtime.transportOutboxId, null)
})

test('history adoption observes each direct request without queuing or recording its payload', t => {
  const outbox = new DaemonOutbox(':memory:')
  const counters = createActivityDeliveryCounters({ origin: 'test' })
  const sent = []
  const runtime = new DaemonDeliveryRuntime({
    outbox, activityDeliveryCounters: counters,
    inflightDeadlineMs: 120000, flushByteBudget: 1048576,
    isConnected: () => true, isReady: () => true,
    send: (...args) => { sent.push(args); return true },
  })
  t.after(() => { runtime.dispose(); outbox.close() })
  const request = { type: 'adopt-shadow-history-ref', id: 'request-1', operation_id: 'operation-1', project: 'private-project', head: 'private-head' }
  assert.equal(runtime.send(request), true)
  assert.equal(sent[0][0], request, 'the request is unchanged')
  assert.equal(typeof sent[0][1], 'function')
  sent[0][1]({ phase: 'sendCall', atMs: 1000, monoMs: 10, queuedFrames: 80 })
  sent[0][1]({ phase: 'senderDispatch', atMs: 31000, monoMs: 30010 })
  sent[0][1]({ phase: 'socketWriteComplete', atMs: 31010, monoMs: 30020, errorCode: null })
  const observed = counters.snapshot().byStage.daemonRequestTransport.lastTransport
  assert.equal(observed.requestId, 'request-1')
  assert.equal(observed.operationId, 'operation-1')
  assert.equal(observed.senderDispatch.monoMs - observed.sendCall.monoMs, 30000)
  assert.ok(!JSON.stringify(observed).includes('private-'))
  assert.deepEqual(outbox.pendingRefs(), [])
  assert.equal(runtime.send({ ...request, id: 'request-2', operation_id: 'operation-2' }), true)
  sent[1][1]({ phase: 'sendCall', atMs: 32000, monoMs: 31010 })
  assert.equal(counters.snapshot().byStage.daemonRequestTransport.lastTransport.requestId, 'request-2')
  runtime.send({ type: 'heartbeat', id: 'other' })
  assert.equal(sent[2].length, 1, 'other direct messages keep the ordinary send path')
})
