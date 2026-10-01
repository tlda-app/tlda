// Live rows must jump ahead of history-walk backfill in the durable outbox.
//
// On 2026-10-01 a deploy restart let the muse-history walk pour 106k
// historical activity events into the same FIFO as 29 agents' live tails; a
// 60k backlog formed and live terminal text arrived ~10min late. Nothing was
// lost -- this file pins the scheduling fix: the outbox carries a lane
// (historical:true at enqueue time), the flush drains the live lane first
// every tick, and FIFO still holds within each lane.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

import { DaemonOutbox } from './outbox.mjs'
import { DaemonDeliveryRuntime } from './delivery-runtime.mjs'

const DEADLINE_MS = 120_000

function harness(t, { runtimeOptions = {}, outboxOptions = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-live-priority-'))
  // created_at has millisecond grain and ids are random, so same-ms inserts
  // have no defined order. Advance the clock per write for deterministic FIFO.
  let writeMs = Date.parse('2026-10-01T04:00:00.000Z')
  const outbox = new DaemonOutbox(join(dir, 'outbox.sqlite'), {
    clock: () => new Date(writeMs++).toISOString(),
    ...outboxOptions,
  })
  const nowMs = { ms: 1_000_000 }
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
  return { dir, nowMs, outbox, delivery, sent, logs }
}

const liveActivity = marker => ({ type: 'activity-event', agent_id: 'fleet:live', marker })
const historicalActivity = marker => ({ type: 'activity-event', agent_id: 'fleet:walk', historical: true, marker })

test('a live row enqueued behind 10k historical rows is offered within one flush tick', t => {
  const { delivery, sent } = harness(t)
  for (let i = 0; i < 10_000; i++) delivery.send(historicalActivity(`hist-${i}`))
  delivery.send(liveActivity('live-1'))

  delivery.flushDurable()

  assert.equal(sent.length, 100, 'one tick offers one 100-row window')
  assert.equal(sent[0].marker, 'live-1', 'the live row jumps 10k historical rows')
  assert.ok(sent.slice(1).every(m => m.historical === true), 'the remainder of the tick is backfill')
})

test('FIFO holds within each lane when live and historical interleave', t => {
  const { delivery, sent } = harness(t)
  delivery.send(liveActivity('live-A'))
  delivery.send(historicalActivity('hist-1'))
  delivery.send(liveActivity('live-B'))
  delivery.send(historicalActivity('hist-2'))

  delivery.flushDurable()

  assert.deepEqual(sent.map(m => m.marker), ['live-A', 'live-B', 'hist-1', 'hist-2'])
})

test('historical rows held for acknowledgement do not consume the live window', t => {
  // The pinned rows live in the historical lane query, so the live claim never
  // sees them: a live row arriving behind a full historical window still goes.
  const { delivery, sent } = harness(t, { runtimeOptions: { maxInflightPerLane: 1000 } })
  for (let i = 0; i < 150; i++) delivery.send(historicalActivity(`hist-${i}`))
  delivery.flushDurable()
  assert.equal(sent.length, 100)

  delivery.send(liveActivity('live-1'))
  delivery.flushDurable()

  assert.equal(sent.length, 151, 'live row plus the 50 unpinned historical rows')
  assert.equal(sent[100].marker, 'live-1', 'the live row leads the tick despite 100 pinned historical rows')
})

test('rows queued before the lane column existed drain as live', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-live-priority-legacy-'))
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
  const histId = outbox.enqueue(historicalActivity('hist-1'))

  assert.deepEqual(outbox.pendingLiveRefs(10).map(r => r.id), ['legacy-1'])
  assert.deepEqual(outbox.pendingHistoricalRefs(10).map(r => r.id), [histId])
  assert.equal(outbox.get('legacy-1').isHistorical, false)
})

test('outboxDepth reports total, lane split, and per-type counts', t => {
  const { outbox } = harness(t)
  outbox.enqueue(liveActivity('live-1'))
  outbox.enqueue(liveActivity('live-2'))
  outbox.enqueue(historicalActivity('hist-1'))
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
  delivery.send(liveActivity('a'))
  delivery.send(liveActivity('b'))
  nowMs.ms += 1001
  delivery.send(liveActivity('c'))
  assert.equal(logs.warn.length, 1, 'crossing 3 pending warns once')
  assert.match(logs.warn[0], /daemon outbox depth 3 crossed warn threshold 3/)
  assert.match(logs.warn[0], /byType=.*"activity-event":3/)

  nowMs.ms += 1001
  delivery.send(liveActivity('d'))
  assert.equal(logs.warn.length, 1, 'a sustained backlog does not re-warn every probe')

  for (const ref of outbox.pendingLiveRefs(10)) outbox.ack(ref.id)
  nowMs.ms += 1001
  delivery.send(liveActivity('e'))
  assert.equal(logs.info.length, 1, 'draining to the resume line clears once')
  assert.match(logs.info[0], /back under 1/)
})
