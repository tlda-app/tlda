// Dynamic-priority selection for the durable outbox: priority is computed at
// selection from (type, created_at, now), never stored.
//
// Two incidents pin this file. 2026-10-01: the muse-history walk poured 106k
// historical events into the same FIFO as live tails and live text arrived
// ~10min late. 2026-10-02: four capture-pane rpc-replies waited 473-534s
// behind bulk traffic because the shared 100-slot window was full of bulk.
// The fix: six priority bands per tick (control/chat/other x fresh/aged, FIFO
// inside each) plus reserved reply capacity (bulk capped below the window).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

import { DaemonOutbox } from './outbox.mjs'
import { DaemonDeliveryRuntime } from './delivery-runtime.mjs'

const DEADLINE_MS = 120_000
const BASE_MS = Date.parse('2026-10-01T04:00:00.000Z')

function harness(t, { runtimeOptions = {}, outboxOptions = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-priority-bands-'))
  // created_at has millisecond grain and ids are random, so same-ms inserts
  // have no defined order. The write clock advances per write (and jumps on
  // demand) for deterministic FIFO and band membership.
  const writeClock = { ms: BASE_MS }
  const outbox = new DaemonOutbox(join(dir, 'outbox.sqlite'), {
    clock: () => new Date(writeClock.ms++).toISOString(),
    ...outboxOptions,
  })
  const nowMs = { ms: BASE_MS + 1000 }
  const sent = []
  const logs = { warn: [], info: [] }
  const delivery = new DaemonDeliveryRuntime({
    outbox,
    send: message => { sent.push(message); return true },
    isConnected: () => true,
    isReady: () => true,
    inflightDeadlineMs: DEADLINE_MS,
    flushByteBudget: 1_048_576,
    now: () => nowMs.ms,
    log: {
      warn: line => logs.warn.push(line),
      info: line => logs.info.push(line),
    },
    ...runtimeOptions,
  })
  t.after(() => {
    delivery.dispose()
    outbox.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, writeClock, nowMs, outbox, delivery, sent, logs }
}

const bulkActivity = marker => ({ type: 'activity-event', agent_id: 'fleet:walk', marker })
const chatMessage = marker => ({ type: 'terminal-chat', agent_id: 'fleet:live', text: 'hi', marker })
const rpcReply = marker => ({ type: 'rpc-reply', id: `rpc-${marker}`, request_fingerprint: 'fp', result: { ok: true }, marker })

test('at the default 100-slot cap, a reply jumps 90 unacked bulk rows', t => {
  const { delivery, sent, logs, outbox } = harness(t)
  for (let i = 0; i < 95; i++) delivery.send(bulkActivity(`bulk-${i}`))
  delivery.flushDurable()
  assert.equal(sent.length, 90, 'bulk stops at maxInflightPerLane - replyReserveSlots')

  delivery.send(rpcReply('capture-1'))
  delivery.send(chatMessage('chat-1'))
  delivery.flushDurable()

  // While bulk saturates its share, only control is claimed: chat shares bulk
  // capacity by design (it jumps bulk in selection order, not in reserved
  // slots), so it waits here and flows once capacity frees below.
  assert.equal(sent.length, 91, 'only the reply is offered; bulk and chat stay held')
  assert.equal(sent[90].marker, 'capture-1', 'the reply leads the tick')
  assert.equal(outbox.pendingCount(), 97, 'offered rows stay durable until acked')
  assert.ok(logs.info.some(l => /offering rpc-reply rpc-reply:rpc-capture-1:fp \(bulkInflight=90 controlInflight=1\)/.test(l)),
    `reply offer must log occupancy, got ${JSON.stringify(logs.info)}`)

  delivery.handleAck('rpc-reply:rpc-capture-1:fp')
  assert.ok(logs.info.some(l => /rpc-reply rpc-reply:rpc-capture-1:fp acked after \d+ms in flight/.test(l)),
    `reply ack must log latency, got ${JSON.stringify(logs.info)}`)
  assert.equal(outbox.get('rpc-reply:rpc-capture-1:fp'), null, 'ack still deletes the row')

  const idsByMarker = new Map(outbox.pending(200).map(r => [r.payload.marker, r.id]))
  for (let i = 0; i < 90; i++) delivery.handleAck(idsByMarker.get(`bulk-${i}`))
  delivery.flushDurable()
  assert.equal(sent[91].marker, 'chat-1', 'chat jumps the remaining bulk once capacity exists')
  assert.equal(sent.length, 97, 'every row is eventually offered')
})

test('bands claim control/chat/other x fresh/aged in order, FIFO inside each', t => {
  const { writeClock, nowMs, delivery, sent } = harness(t)
  // Aged rows first (below the cutoff), then fresh rows; insertion interleaves
  // classes so the offer order proves selection, not insertion.
  const aged = [
    bulkActivity('aged-bulk-A'), chatMessage('aged-chat-A'), rpcReply('aged-reply-A'),
    bulkActivity('aged-bulk-B'), chatMessage('aged-chat-B'), rpcReply('aged-reply-B'),
  ]
  for (const m of aged) delivery.send(m)
  writeClock.ms += 60_000
  nowMs.ms = writeClock.ms + 1000
  const fresh = [
    bulkActivity('fresh-bulk-A'), chatMessage('fresh-chat-A'), rpcReply('fresh-reply-A'),
    bulkActivity('fresh-bulk-B'), chatMessage('fresh-chat-B'), rpcReply('fresh-reply-B'),
  ]
  for (const m of fresh) delivery.send(m)

  delivery.flushDurable()

  assert.deepEqual(sent.map(m => m.marker), [
    'fresh-reply-A', 'fresh-reply-B',
    'aged-reply-A', 'aged-reply-B',
    'fresh-chat-A', 'fresh-chat-B',
    'aged-chat-A', 'aged-chat-B',
    'fresh-bulk-A', 'fresh-bulk-B',
    'aged-bulk-A', 'aged-bulk-B',
  ])
})

test('on retry, rows re-compete at current priority: the reply jumps, aged bulk sinks', t => {
  const { writeClock, nowMs, delivery, sent } = harness(t)
  delivery.send(bulkActivity('bulk-old'))
  delivery.send(rpcReply('reply-old'))
  delivery.flushDurable()
  assert.deepEqual(sent.map(m => m.marker), ['reply-old', 'bulk-old'])

  // Past the deadline and past freshness for the first rows; the new bulk row
  // is written at the new now, so it is fresh.
  nowMs.ms += DEADLINE_MS + 31_000
  writeClock.ms = nowMs.ms
  delivery.send(bulkActivity('bulk-new'))
  delivery.flushDurable()

  assert.deepEqual(sent.slice(2).map(m => m.marker),
    ['reply-old', 'bulk-new', 'bulk-old'],
    'control-first regardless of age; fresh bulk ahead of aged bulk')
})

test('outboxDepth reports total, live/historical split, and per-type counts', t => {
  const { outbox } = harness(t)
  outbox.enqueue({ type: 'activity-event', marker: 'live-1' })
  outbox.enqueue({ type: 'activity-event', marker: 'live-2' })
  outbox.enqueue({ type: 'activity-event', historical: true, marker: 'hist-1' })
  outbox.enqueue({ type: 'agent-route', agent_id: 'fleet:x' })
  outbox.enqueue({ type: 'terminal-chat', agent_id: 'fleet:x', text: 'hi' })

  assert.deepEqual(outbox.outboxDepth(), {
    pending: 5,
    live: 4,
    historical: 1,
    byType: { 'activity-event': 3, 'agent-route': 1, 'terminal-chat': 1 },
  })
})

test('depth warn fires once on crossing and clears once below resume', t => {
  const { nowMs, outbox, delivery, logs } = harness(t, {
    runtimeOptions: {
      isConnected: () => false,
      outboxDepthWarnAt: 3,
      outboxDepthWarnClearAt: 1,
    },
  })
  delivery.send(bulkActivity('a'))
  delivery.send(bulkActivity('b'))
  nowMs.ms += 1001
  delivery.send(bulkActivity('c'))
  assert.equal(logs.warn.length, 1, 'crossing 3 pending warns once')
  assert.match(logs.warn[0], /daemon outbox depth 3 crossed warn threshold 3/)
  assert.match(logs.warn[0], /byType=.*"activity-event":3/)

  nowMs.ms += 1001
  delivery.send(bulkActivity('d'))
  assert.equal(logs.warn.length, 1, 'a sustained backlog does not re-warn every probe')

  for (const ref of outbox.pendingBandRefs({ excludeTypes: ['rpc-reply', 'terminal-chat', 'terminal_attention'], cutoff: new Date(0).toISOString(), fresh: true, limit: 10 })) outbox.ack(ref.id)
  nowMs.ms += 1001
  delivery.send(bulkActivity('e'))
  assert.equal(logs.info.length, 1, 'draining to the resume line clears once')
  assert.match(logs.info[0], /back under 1/)
})

test('rows queued before the provenance column existed stay readable and selectable', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-priority-bands-legacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'outbox.sqlite')
  const legacy = new Database(file)
  legacy.exec(`
    CREATE TABLE daemon_outbox (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      last_attempt_at TEXT,
      last_error TEXT,
      dead_lettered_at TEXT,
      dead_letter_reason TEXT
    );
    INSERT INTO daemon_outbox (id, type, payload_json, attempts, created_at)
    VALUES ('legacy-1', 'activity-event', '{"type":"activity-event"}', 0, '2026-09-20T00:00:00.000Z');
  `)
  legacy.close()

  const outbox = new DaemonOutbox(file)
  t.after(() => outbox.close())

  assert.equal(outbox.get('legacy-1').isHistorical, false)
  const refs = outbox.pendingBandRefs({
    excludeTypes: ['rpc-reply', 'terminal-chat', 'terminal_attention'],
    cutoff: '2026-10-01T00:00:00.000Z',
    fresh: false,
    limit: 10,
  })
  assert.deepEqual(refs.map(r => r.id), ['legacy-1'], 'the legacy row claims in the aged band')
})

test('reserve and cutoff misconfiguration fails at construction, not mid-flush', () => {
  const outbox = { pendingBandRefs: () => [] }
  const base = {
    outbox,
    send: () => true,
    isConnected: () => true,
    isReady: () => true,
    inflightDeadlineMs: DEADLINE_MS,
    flushByteBudget: 1024,
  }
  assert.throws(() => new DaemonDeliveryRuntime({ ...base, replyReserveSlots: 100 }), /replyReserveSlots/)
  assert.throws(() => new DaemonDeliveryRuntime({ ...base, replyReserveSlots: -1 }), /replyReserveSlots/)
  assert.throws(() => new DaemonDeliveryRuntime({ ...base, priorityFreshCutoffMs: -1 }), /priorityFreshCutoffMs/)
  assert.doesNotThrow(() => new DaemonDeliveryRuntime({ ...base, replyReserveSlots: 0 }))
})
