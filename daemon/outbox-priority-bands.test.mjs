// Dynamic-priority selection for the durable outbox: priority is computed at
// selection from (type, event time, now), never stored.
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

test('newly queued old history cannot take the default bulk window ahead of fresh live activity', t => {
  const { nowMs, writeClock, delivery, sent, outbox } = harness(t)
  const oldTime = new Date(BASE_MS - 19 * 86400_000).toISOString()
  for (let i = 0; i < 100; i++) {
    delivery.send({ ...bulkActivity(`history-${i}`), historical: true, ts: oldTime })
  }
  delivery.send({ ...bulkActivity('live'), ts: new Date(nowMs.ms).toISOString() })
  delivery.flushDurable()

  assert.equal(sent.length, 90, 'the default reply reserve is preserved')
  assert.equal(sent[0].marker, 'live', 'old event time keeps newly enqueued history aged')
  assert.equal(sent[1].marker, 'history-0', 'aged history retains enqueue FIFO')
  assert.ok(outbox.pending(200).every(row => Date.parse(row.createdAt) >= BASE_MS), 'enqueue age is unchanged')
  assert.ok(writeClock.ms > BASE_MS)
})

test('a live row that aged while waiting still precedes later-enqueued old history', t => {
  const { nowMs, writeClock, delivery, sent } = harness(t)
  delivery.send({ ...bulkActivity('waiting-live'), ts: new Date(BASE_MS).toISOString() })
  nowMs.ms = BASE_MS + 111_000
  writeClock.ms = nowMs.ms - 22_000
  for (let i = 0; i < 100; i++) {
    delivery.send({ ...bulkActivity(`history-${i}`), historical: true, ts: new Date(BASE_MS - 19 * 86400_000).toISOString() })
  }
  delivery.flushDurable()
  assert.equal(sent[0].marker, 'waiting-live', 'both are aged, so earlier enqueue wins')
  assert.equal(sent.length, 90)
})

test('retry recomputes activity age without changing enqueue-time unanswered retirement', t => {
  const { nowMs, writeClock, delivery, sent, outbox } = harness(t)
  delivery.send({ ...bulkActivity('old-history'), historical: true, ts: new Date(BASE_MS - 19 * 86400_000).toISOString() })
  delivery.flushDurable()
  const original = outbox.pending()[0]
  for (let i = 0; i < 5; i++) {
    nowMs.ms += DEADLINE_MS + 1
    writeClock.ms = nowMs.ms
    delivery.send({ ...bulkActivity(`live-${i}`), ts: new Date(nowMs.ms).toISOString() })
    const before = sent.length
    delivery.flushDurable()
    assert.equal(sent[before].marker, `live-${i}`, 'fresh live work leads each retry tick')
    assert.ok(sent.slice(before).some(row => row.marker === 'old-history'))
  }
  const retried = outbox.get(original.id)
  assert.equal(retried.createdAt, original.createdAt)
  assert.equal(retried.unansweredCount, 5)
  assert.equal(retried.deadLetteredAt, null, 'old source time does not satisfy one-hour enqueue-age retirement')
})

test('source timestamp normalization and explicit fallback preserve existing clocks', t => {
  const { outbox, nowMs } = harness(t)
  const created = new Date(BASE_MS).toISOString()
  const cases = [
    ['offset', { type: 'activity-event', ts: '2026-10-01T00:00:00-04:00' }, created],
    ['missing', { type: 'activity-event' }, created],
    ['invalid', { type: 'activity-event', ts: 'not a timestamp' }, created],
    ['future', { type: 'activity-event', ts: '2026-10-02T04:00:00.000Z' }, '2026-10-02T04:00:00.000Z'],
    ['distant-future', { type: 'activity-event', ts: '+010000-01-01T00:00:00.000Z' }, '+010000-01-01T00:00:00.000Z'],
    ['other', { type: 'terminal-chat', ts: '2026-09-01T00:00:00.000Z' }, created],
  ]
  for (const [id, message, expected] of cases) {
    // Pin the enqueue clock independently for each case.
    outbox.clock = () => created
    outbox.enqueue(message, { id })
    const row = outbox.db.prepare('SELECT created_at, event_time_ms FROM daemon_outbox WHERE id = ?').get(id)
    assert.equal(row.created_at, created)
    assert.equal(row.event_time_ms, Date.parse(expected), id)
  }
  assert.deepEqual(outbox.pendingBandRefs({ types: ['activity-event'], cutoff: new Date(nowMs.ms + 31_000).toISOString(), fresh: true }).map(row => row.id), ['distant-future', 'future'])
})

test('age claims use covering references and do not parse payloads', t => {
  const { outbox } = harness(t)
  outbox.enqueue({ ...bulkActivity('history'), ts: new Date(BASE_MS - 86400_000).toISOString() }, { id: 'history' })
  outbox.enqueue({ ...bulkActivity('live'), ts: new Date(BASE_MS).toISOString() }, { id: 'live' })
  // The retained scalar is sufficient after enqueue. A claim that tries to
  // re-derive age by parsing payload_json will fail on this control.
  outbox.db.prepare('UPDATE daemon_outbox SET payload_json = ?').run('invalid JSON')
  const refs = outbox.pendingBandRefs({ types: ['activity-event'], cutoff: new Date(BASE_MS - 30_000).toISOString(), fresh: true })
  assert.deepEqual(refs.map(row => row.id), ['live'])
  const sql = [...outbox._bandRefStmts.values()][0].source
  const args = ['activity-event', BASE_MS - 30_000, 100]
  const plan = outbox.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args)
  assert.ok(plan.some(row => /SEARCH.*daemon_outbox_pending_event_time_idx.*event_time_ms/.test(row.detail)), JSON.stringify(plan))
  // SQLite may label a partial index "USING INDEX" even when every Column
  // opcode reads the index. Check the actual reads rather than that label.
  const tableRoot = outbox.db.prepare("SELECT rootpage FROM sqlite_master WHERE type='table' AND name='daemon_outbox'").get().rootpage
  const tableReads = query => {
    const ops = outbox.db.prepare(`EXPLAIN ${query}`).all(...args)
    const cursors = new Set(ops.filter(op => op.opcode === 'OpenRead' && op.p2 === tableRoot).map(op => op.p1))
    return ops.filter(op => op.opcode === 'Column' && cursors.has(op.p1))
  }
  assert.deepEqual(tableReads(sql), [], 'claims read the covering references, not table records')
  outbox.db.exec(`
    DROP INDEX daemon_outbox_pending_type_idx;
    CREATE INDEX daemon_outbox_pending_type_idx ON daemon_outbox(type,created_at,id)
    WHERE dead_lettered_at IS NULL;
  `)
  const oldIndexQuery = sql.replace(/FROM daemon_outbox(?: INDEXED BY [a-z_]+)?/, 'FROM daemon_outbox INDEXED BY daemon_outbox_pending_type_idx')
  assert.ok(tableReads(oldIndexQuery).length > 0, 'the old index is a positive control for table reads')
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
    INSERT INTO daemon_outbox (id, type, payload_json, attempts, created_at, last_attempt_at)
    VALUES ('legacy-2', 'activity-event', '{"type":"activity-event","ts":"2026-09-20T00:00:00-04:00"}', 3, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:01.000Z');
    INSERT INTO daemon_outbox (id, type, payload_json, attempts, created_at)
    VALUES ('legacy-3', 'activity-event', '{"type":"activity-event","ts":"invalid"}', 0, '2026-10-01T00:00:00.000Z');
    CREATE INDEX daemon_outbox_pending_idx ON daemon_outbox(created_at,id) WHERE dead_lettered_at IS NULL;
    CREATE INDEX daemon_outbox_pending_type_idx ON daemon_outbox(type,created_at,id) WHERE dead_lettered_at IS NULL;
  `)
  legacy.close()

  let outbox = new DaemonOutbox(file)
  t.after(() => outbox.close())

  assert.equal(outbox.get('legacy-1').isHistorical, false)
  assert.equal(outbox.db.prepare('SELECT event_time_ms FROM daemon_outbox WHERE id = ?').get('legacy-1').event_time_ms, Date.parse('2026-09-20T00:00:00.000Z'))
  const migrated = outbox.db.prepare('SELECT event_time_ms,created_at,attempts,last_attempt_at FROM daemon_outbox WHERE id = ?').get('legacy-2')
  assert.deepEqual(migrated, {
    event_time_ms: Date.parse('2026-09-20T04:00:00.000Z'),
    created_at: '2026-10-01T00:00:00.000Z', attempts: 3, last_attempt_at: '2026-10-01T00:00:01.000Z',
  })
  assert.equal(outbox.db.prepare('SELECT event_time_ms FROM daemon_outbox WHERE id = ?').get('legacy-3').event_time_ms, Date.parse('2026-10-01T00:00:00.000Z'))
  for (const name of ['daemon_outbox_pending_idx', 'daemon_outbox_pending_type_idx']) {
    assert.ok(outbox.db.prepare(`PRAGMA index_info(${name})`).all().some(col => col.name === 'event_time_ms'))
  }
  const refs = outbox.pendingBandRefs({
    excludeTypes: ['rpc-reply', 'terminal-chat', 'terminal_attention'],
    cutoff: '2026-10-01T00:00:00.000Z',
    fresh: false,
    limit: 10,
  })
  assert.deepEqual(refs.map(r => r.id), ['legacy-1', 'legacy-2'], 'valid source time migrates while the missing timestamp keeps enqueue age')
  // Completed migration is not repeated at the next startup. Simulate an old
  // binary's later insert too: its NULL scalar must still be migrated once.
  outbox.db.prepare('UPDATE daemon_outbox SET payload_json = ? WHERE id = ?').run('invalid JSON', 'legacy-2')
  outbox.db.prepare(`INSERT INTO daemon_outbox (id,type,payload_json,created_at)
    VALUES ('later-legacy','activity-event',?,'2026-10-02T00:00:00.000Z')
  `).run('{"type":"activity-event","ts":"2026-09-21T00:00:00.000Z"}')
  outbox.close()
  outbox = new DaemonOutbox(file)
  assert.equal(outbox.db.prepare('SELECT event_time_ms FROM daemon_outbox WHERE id = ?').get('legacy-2').event_time_ms, migrated.event_time_ms)
  assert.equal(outbox.db.prepare('SELECT event_time_ms FROM daemon_outbox WHERE id = ?').get('later-legacy').event_time_ms, Date.parse('2026-09-21T00:00:00.000Z'))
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
