import path from 'path'
import Database from 'better-sqlite3'
import { randomUUID } from 'crypto'
import { DAEMON_OUTBOX_ID_FIELD } from '../shared/daemon-delivery.mjs'
import { SqliteTransportOutbox, parseTransportOutboxRow } from '../shared/fleet-transport.mjs'

export const OUTBOX_ID_FIELD = DAEMON_OUTBOX_ID_FIELD
export const DEFAULT_MAX_ATTEMPTS = 5

// Live-vs-backfill backpressure line. At 03:42Z on 2026-10-01 a deploy restart
// let the muse-history walk pour 106k historical activity events into the same
// durable FIFO as 29 agents' live tails; a 60k backlog formed and live terminal
// text arrived ~10min late. The flush offers 100 rows per tick, so 5000 pending
// is ~50 ticks of backlog -- deep enough that normal live bursts never touch
// it, shallow enough that a runaway walk pauses within a minute. Resume at
// 1000 for hysteresis: without the gap the walk would flap one batch at a time
// against the line. The same pair drives the depth warn log (delivery-runtime)
// and the walk gate (jsonl-ingestor); this module owns the numbers so the three
// cannot drift apart.
export const OUTBOX_BACKPRESSURE_PAUSE_AT = 5000
export const OUTBOX_BACKPRESSURE_RESUME_AT = 1000

const EXTRA_COLUMNS = [
  { name: 'dead_lettered_at', definition: 'TEXT' },
  { name: 'dead_letter_reason', definition: 'TEXT' },
  // Nullable on purpose: the shared insert binds every extra column
  // explicitly, so a NOT NULL here would turn each enqueue into a silently
  // ignored row. Reads normalize NULL to 0 (see recordUnanswered/parseRow).
  { name: 'unanswered_count', definition: 'INTEGER DEFAULT 0' },
  { name: 'last_unanswered_at', definition: 'TEXT' },
  // Provenance, telemetry-only: 1 when the enqueued message carried
  // historical:true (history-walk output), else 0. Same NULL rule as
  // unanswered_count -- legacy rows predate the column and read as live. This
  // feeds the live/historical split in outboxDepth only; selection orders by
  // (type, event time, now) and never reads this column.
  { name: 'is_historical', definition: 'INTEGER DEFAULT 0' },
  // Activity freshness follows its original event time. Other messages, and
  // activity with no valid source time, retain enqueue-time freshness. This
  // clock never replaces created_at for retries or dead-letter decisions.
  { name: 'event_time_ms', definition: 'INTEGER' },
]

function nowIso() {
  return new Date().toISOString()
}

function eventTimeMs(message, createdAt) {
  const sourceMs = message?.type === 'activity-event' && typeof message.ts === 'string'
    ? Date.parse(message.ts)
    : NaN
  return Number.isFinite(sourceMs) ? sourceMs : Date.parse(createdAt)
}

function parseRow(row) {
  const parsed = parseTransportOutboxRow(row)
  if (!parsed) return null
  return {
    ...parsed,
    deadLetteredAt: row.dead_lettered_at,
    deadLetterReason: row.dead_letter_reason,
    unansweredCount: row.unanswered_count ?? 0,
    lastUnansweredAt: row.last_unanswered_at,
    isHistorical: (row.is_historical ?? 0) === 1,
  }
}

export class DaemonOutbox {
  constructor(dbPath, { clock = nowIso, maxAttempts = DEFAULT_MAX_ATTEMPTS } = {}) {
    this.dbPath = dbPath
    this.clock = clock
    this.maxAttempts = maxAttempts
    this.db = new Database(dbPath)
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('busy_timeout = 5000')
    // Migrate before the queue prepares its statements: the shared insert
    // names every extra column, so preparing against a legacy table throws
    // before any post-construction migration could run. A missing table needs
    // no migration -- the queue creates it with all columns below.
    if (this.tableExists('daemon_outbox')) {
      this.db.transaction(() => {
        for (const col of EXTRA_COLUMNS) this.ensureColumn('daemon_outbox', col.name, col.definition)
        this.migrateEventTimes()
        for (const index of ['daemon_outbox_pending_idx', 'daemon_outbox_pending_type_idx']) {
          const columns = this.db.prepare(`PRAGMA index_info(${index})`).all()
          if (columns.length && !columns.some(col => col.name === 'event_time_ms')) {
            this.db.exec(`DROP INDEX ${index}`)
          }
        }
      })()
    }
    this.queue = new SqliteTransportOutbox(this.db, {
      tableName: 'daemon_outbox',
      clock,
      extraColumns: EXTRA_COLUMNS,
      indexes: [
        `CREATE INDEX IF NOT EXISTS daemon_outbox_pending_idx
          ON daemon_outbox(created_at, id, type, event_time_ms)
          WHERE dead_lettered_at IS NULL`,
        `CREATE INDEX IF NOT EXISTS daemon_outbox_pending_type_idx
          ON daemon_outbox(type, created_at, id, event_time_ms)
          WHERE dead_lettered_at IS NULL`,
        `CREATE INDEX IF NOT EXISTS daemon_outbox_pending_event_time_idx
          ON daemon_outbox(event_time_ms, created_at, id, type)
          WHERE dead_lettered_at IS NULL`,
      ],
      pendingWhere: 'dead_lettered_at IS NULL',
    })
    for (const col of EXTRA_COLUMNS) this.ensureColumn('daemon_outbox', col.name, col.definition)
    this.deadLetterStmt = this.db.prepare(`
      UPDATE daemon_outbox
      SET last_error = ?,
          dead_lettered_at = ?,
          dead_letter_reason = ?
      WHERE id = ?
    `)
    this.pendingCountStmt = this.db.prepare('SELECT count(*) AS count FROM daemon_outbox WHERE dead_lettered_at IS NULL')
    this.deadLetterCountStmt = this.db.prepare('SELECT count(*) AS count FROM daemon_outbox WHERE dead_lettered_at IS NOT NULL')
    // COALESCE because the shared insert writes extra columns explicitly,
    // so existing rows (and rows written before this column existed) hold
    // NULL rather than the DEFAULT 0.
    this.recordUnansweredStmt = this.db.prepare(`
      UPDATE daemon_outbox
      SET unanswered_count = COALESCE(unanswered_count, 0) + 1,
          last_unanswered_at = ?
      WHERE id = ?
      RETURNING unanswered_count
    `)
    // Band-claim statements are prepared lazily per (type set, band): the class
    // sets are fixed (see delivery-policy), so at most six statements exist.
    this._bandRefStmts = new Map()
    this.depthByTypeStmt = this.db.prepare(`
      SELECT type, COALESCE(is_historical, 0) AS historical, count(*) AS count
      FROM daemon_outbox
      WHERE dead_lettered_at IS NULL
      GROUP BY type, historical
    `)
  }

  tableExists(table) {
    return !!this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table)
  }

  ensureColumn(table, name, type) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all()
    if (!cols.some(col => col.name === name)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
    }
  }

  migrateEventTimes() {
    // NULL means not migrated, including rows written by an older binary after
    // a rollback. Fill even the fallback, so each queued row is parsed once.
    // Bound payload reads during this startup migration; claims never read them.
    const read = this.db.prepare(`
      SELECT id, type, payload_json, created_at FROM daemon_outbox
      WHERE dead_lettered_at IS NULL AND event_time_ms IS NULL AND id > ?
      ORDER BY id LIMIT 100
    `)
    const write = this.db.prepare('UPDATE daemon_outbox SET event_time_ms = ? WHERE id = ?')
    let after = ''
    for (;;) {
      const rows = read.all(after)
      if (!rows.length) break
      for (const row of rows) {
        const message = row.type === 'activity-event' ? JSON.parse(row.payload_json) : null
        write.run(eventTimeMs(message, row.created_at), row.id)
      }
      after = rows.at(-1).id
    }
  }

  enqueue(message, { id = null } = {}) {
    const outboxId = id || randomUUID()
    const payload = { ...message, [OUTBOX_ID_FIELD]: outboxId }
    const createdAt = this.clock()
    this.queue.insert({
      id: outboxId,
      type: message.type || '',
      payload,
      createdAt,
      extra: {
        is_historical: message?.historical === true ? 1 : 0,
        event_time_ms: eventTimeMs(message, createdAt),
      },
      ignoreDuplicate: true,
    })
    return outboxId
  }

  pending(limit = 100) {
    return this.queue.pending([], limit).map(parseRow)
  }

  // Same order, minus the types the caller cannot currently send. See
  // SqliteTransportOutbox.pendingExcludingTypes for why this is not a filter
  // applied after the fetch.
  pendingExcludingTypes(types = [], limit = 100) {
    return this.queue.pendingExcludingTypes(types, [], limit).map(parseRow)
  }

  // The claim step: which rows are waiting, and of what type, without their
  // payloads. Pair with getWithSize() to read only what you are going to send.
  pendingRefs(limit = 100) {
    return this.queue.pendingRefs([], limit)
  }

  pendingRefsExcludingTypes(types = [], limit = 100) {
    return this.queue.pendingRefsExcludingTypes(types, [], limit)
  }

  pendingRefsOfTypes(types = [], limit = 100) {
    return this.queue.pendingRefsOfTypes(types, [], limit)
  }

  // Priority-band claim: the same id+type refs as pendingRefs, restricted to
  // one (class, freshness band). Priority is evaluated here at selection from
  // (type, event time, cutoff) -- no rank is stored. The original activity
  // timestamp determines freshness, including on retries; created_at still
  // provides FIFO within each band. A covering index keeps those claims off
  // the payload, including when a history walk has just enqueued old events.
  //
  // Pass `types` for an IN-list class (control, chat) or `excludeTypes` for
  // the open-ended remainder class (other), which stays correct if new durable
  // types appear.
  pendingBandRefs({ types = null, excludeTypes = null, cutoff, fresh = true, limit = 100 } = {}) {
    const include = [...new Set((types || []).filter(Boolean).map(String))].sort()
    const exclude = [...new Set((excludeTypes || []).filter(Boolean).map(String))].sort()
    if (include.length && exclude.length) {
      throw new Error('pendingBandRefs takes types or excludeTypes, not both')
    }
    if (!include.length && !exclude.length) return []
    const key = `${include.length ? `in:${include.join(',')}` : `notin:${exclude.join(',')}`}:${fresh ? 'fresh' : 'aged'}`
    const canContainActivity = include.length
      ? include.includes('activity-event')
      : !exclude.includes('activity-event')
    let stmt = this._bandRefStmts.get(key)
    if (!stmt) {
      const typePredicate = include.length
        ? `AND type IN (${include.map(() => '?').join(',')})`
        : `AND type NOT IN (${exclude.map(() => '?').join(',')})`
      // Control/chat-only bands retain their existing enqueue-time range scan.
      // Consult original event time only when this band can contain activity.
      const timeColumn = canContainActivity ? 'event_time_ms' : 'created_at'
      const bandPredicate = `AND ${timeColumn} ${fresh ? '>=' : '<'} ?`
      // Fresh activity must not scan an entire historical backlog to find its
      // references. Range-scan event age, then order only those references by
      // enqueue FIFO. Aged claims use the FIFO covering index and stop at LIMIT.
      const index = canContainActivity && fresh
        ? 'INDEXED BY daemon_outbox_pending_event_time_idx'
        : ''
      stmt = this.db.prepare(`
        SELECT id, type FROM daemon_outbox ${index}
        WHERE dead_lettered_at IS NULL
          ${typePredicate}
          ${bandPredicate}
        ORDER BY created_at ASC, id ASC
        LIMIT ?
      `)
      this._bandRefStmts.set(key, stmt)
    }
    const typeParams = include.length ? include : exclude
    return stmt.all(...typeParams, canContainActivity ? Date.parse(cutoff) : cutoff, limit)
  }

  // Depth telemetry for the ops surface (activity-delivery-metrics) and the
  // depth warn line: total pending plus the live/historical split and the
  // per-type breakdown, from one grouped count.
  outboxDepth() {
    const byType = {}
    let live = 0
    let historical = 0
    for (const row of this.depthByTypeStmt.all()) {
      byType[row.type] = (byType[row.type] || 0) + row.count
      if (row.historical) historical += row.count
      else live += row.count
    }
    return { pending: live + historical, live, historical, byType }
  }

  // get(), plus the payload's size on the wire, taken from the stored JSON
  // before it is parsed -- so a caller spending a byte budget bills itself for
  // what it actually sent rather than estimating.
  getWithSize(id) {
    const raw = this.queue.get(id)
    if (!raw) return null
    const parsed = parseRow(raw)
    if (!parsed) return null
    parsed.payloadBytes = raw.payload_json.length
    return parsed
  }

  markAttempt(id) {
    this.queue.markAttempt(id)
  }

  markError(id, error, { deadLetterEligible = true } = {}) {
    const message = this.queue.markError(id, error)
    const row = this.get(id)
    if (deadLetterEligible && row && row.attempts >= this.maxAttempts) {
      this.deadLetter(id, message)
      return { deadLettered: true, attempts: row.attempts, error: message }
    }
    return { deadLettered: false, attempts: row?.attempts || 0, error: message }
  }

  markTransientError(id, error) {
    const message = this.queue.markError(id, error)
    return { deadLettered: false, attempts: this.get(id)?.attempts || 0, error: message }
  }

  // The server took this row and never answered. Recording touches neither
  // attempts nor last_error; the delivery runtime decides the row's fate from
  // the returned count. 0 when the ledger no longer holds the id.
  recordUnanswered(id) {
    return this.recordUnansweredStmt.get(this.clock(), id)?.unanswered_count ?? 0
  }

  deadLetter(id, reason) {
    const message = String(reason?.message || reason || 'delivery failed')
    this.deadLetterStmt.run(message, this.clock(), message, id)
  }

  get(id) {
    return parseRow(this.queue.get(id))
  }

  ack(id) {
    this.queue.ack(id)
  }

  count() {
    return this.queue.count()
  }

  pendingCount() {
    return this.pendingCountStmt.get().count
  }

  deadLetterCount() {
    return this.deadLetterCountStmt.get().count
  }

  close() {
    this.db.close()
  }
}

export function defaultOutboxPath(configDir, suffix = '') {
  return path.join(configDir, `daemon-outbox${suffix}.sqlite`)
}
