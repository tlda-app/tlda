/**
 * FleetStore — SQLite as the single source of truth for fleet events.
 *
 * Every event goes through share() → one row in the `events` table.
 * State.json is a write-through cache, regenerable from SQLite.
 * JSONL is an optional append-only backup.
 *
 * Event types:
 *   - chat: agent-to-agent message
 *   - delegate: task assignment
 *   - task_done: task completion
 *   - task_update: status change (working, idle, blocked, rejected)
 *   - report: self-review submission
 *   - register: agent registration
 *   - lifecycle: name_change, deregister, cleanup, adopt, etc.
 */

import { choiceTaskAnswer } from './choice-task.mjs';
import { reviewDigest, actionTitles, destinationKey, checkResult, checkReconciliation } from './reviewed-fleet-action.mjs';
import { renameDocHistory, renameFleetReferences } from './project-rename-references.mjs'
import { docHistoryDbPath } from './doc-history-store.mjs'
import Database from 'better-sqlite3';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { isDeepStrictEqual } from 'node:util';
import { taskStateDigest } from '../../shared/task-state-digest.mjs';
import { isActualFleetActivity, isUsageLimitRefusal } from './fleet-event-activity.mjs';
import { chatCounterpartsForCandidates, agentActivityPage } from './fleet-panel-queries.mjs';

import { createLiveStore } from '../../shared/live-store.ts';
import { PSEUDO_LABELS, addressTerms, astReadsScopeIdentity, canonicalAstKey, dependencyTerms, parseFilter, evalExpr, evalExprDirectional, astReadsSubscriberLabels, labelsForAgent, walkAgentSetExpr } from '../../shared/fleet-labels.mjs';
import { DEFAULT_SUBSCRIPTION_QUERY, DEFAULT_SUBSCRIPTION_POLICY } from '../../shared/subscriptions.mjs';
import { allTermFtsQuery, anyTermFtsQuery, ftsQueryTerms } from '../../shared/fts-query.mjs';
import { parseUnifiedFilter } from '../../shared/unified-filter-grammar.mjs';
import { setRecipientAttachmentState } from '../../shared/inbox-reference-materialization.mjs';
import { normalizeActivityHealth } from '../../shared/activity-health.mjs';
import { ownerLabelRecipientId } from '../../shared/hosted-events-config.mjs';
import { MODES as INTERACTION_MODES } from '../../shared/agent-mode.mjs';

// isFleetRosterAgent only. fleetRosterCategory went with the count's move:
// the store no longer categorises an agent, it is told which ids are alive and
// joins that against its own roster.
import {
  RUNTIME_KIND,
  RUNTIME_STATUS,
  assertRuntimeState,
  isFleetRosterAgent,
  runtimeState,
} from '../../shared/fleet-runtime-status.mjs';
import { agentSpanPredicate, conjunctiveSenderSpans, conjunctiveTimeWindow, filterExcludesSessions, hasConjunctiveId, messageFilterSqlCompiler } from './message-filter-sql.mjs';
import { createTaskDocMaterializer } from './task-doc-materializer.mjs';
import { CHAT_HISTORY_EVENT_TYPES, agentSpansCover, earlierBound, laterBound, resolveNameAt } from './fleet-history.mjs';
import { appendSlowQueryLine } from './slowquery-log.mjs';

export { CHAT_HISTORY_EVENT_TYPES } from './fleet-history.mjs';

// Persistent DB under ~/.config/tlda/ (survives macOS reboots).
// Previously /tmp/fleet.db which got wiped on reboot — lost all agents/state.
// Excluded from Spotlight via a .metadata_never_index file next to the DB.
const DB_PATH = path.join(os.homedir(), '.config', 'tlda', 'fleet.db');
const FLEET_DIR = path.join(os.homedir(), '.fleet');
// Largest result payload transport_operations will store for replay. Above this
// the row is kept and the payload dropped; see recordTransportOperationResult.
// 64 KiB clears every ordinary operation (chat, heartbeat, report-close are all
// well under 1 KB) and excludes the bulk reads that filled the volume.
const TRANSPORT_PAYLOAD_MAX_BYTES = Number(process.env.TLDA_TRANSPORT_PAYLOAD_MAX_BYTES) || 65536;
// Marker key for a row whose payload was dropped. Deliberately unlikely to collide
// with a real result field, since a result that happened to carry it would be
// mistaken for an omitted one and re-executed.
const TRANSPORT_PAYLOAD_OMITTED = '__tlda_payload_omitted';
function envNumber(name, fallback) {
  if (process.env[name] == null || process.env[name] === '') return fallback;
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
const TRANSPORT_OPERATION_RETENTION_HOURS = envNumber('TLDA_TRANSPORT_OPERATION_RETENTION_HOURS', 24);
const TRANSPORT_OPERATION_ACCEPTED_RETENTION_HOURS = envNumber('TLDA_TRANSPORT_OPERATION_ACCEPTED_RETENTION_HOURS', 168);
const TRANSPORT_OPERATION_PRUNE_INTERVAL_MS = envNumber('TLDA_TRANSPORT_OPERATION_PRUNE_INTERVAL_MS', 10 * 60 * 1000);
const TRANSPORT_OPERATION_PRUNE_BATCH_MAX = envNumber('TLDA_TRANSPORT_OPERATION_PRUNE_BATCH_MAX', 500);
// Slow queries are appended here as JSON lines, alongside stdout. Readable after
// the fact the way client.log is, so naming a slow query does not depend on
// someone tailing `fly logs` at the instant it fires. The file and its size
// cap are slowquery-log.mjs's.
const WIRETAP_EVENT_TYPES = new Set(['chat', 'delegate', 'task_done']);

function statementArgs(params) {
  if (params === undefined) return [];
  return Array.isArray(params) ? params : [params];
}

// Newest first, bucketed to the MINUTE — Skip's design, from the screen rather
// than from a profile:
//
//   "the sort should be on what the active row actually shows — basically in
//    minute increments... that way if agents are active they're not always
//    jumping around in the list."
//
// The agents panel displays minutes, so ordering on milliseconds sorts on
// precision the user cannot see. Every heartbeat rewrote a timestamp, changed
// the order, and moved rows under him. Bucketing to the displayed granularity
// means a row only moves when what it *shows* has changed.
//
// So this is a CORRECTNESS fix before it is a speed one, in two ways. The old
// comparator also mapped every missing or unparseable timestamp to 0 via
// `new Date(x).getTime() || 0`, so all such rows compared EQUAL and
// `Array.prototype.sort` was free to reorder them between renders — 261 of the
// 6521 live rows have a NULL timestamp, so that was not hypothetical. Minute
// buckets plus the `id` tiebreak below make the order total and deterministic:
// the list stops moving on its own.
//
// That invariant is not new here — the keyset pagination cursor below
// (`agents.last_seen < @lastSeen OR (... AND agents.id < @id)`) already depends
// on it, since SQLite compares those TEXT columns the same way. Verified on the
// live database: 6488 of 6488 non-null `last_seen`/`last_active` values are
// exactly 24 characters in that format, zero exceptions. Writers produce them
// with `toISOString()`. If a writer ever emits another format the cursor breaks
// too, so there is one invariant to hold, not two.
//
// Why it matters: the previous version built two Date objects per comparison.
// This is the comparator for sorted-insert into the in-memory agent index, so it
// runs on EVERY agent update, and a sort of the ~2000-agent roster is ~22000
// comparisons — ~44000 Date allocations and string parses each time. The live
// lag profiler caught it on its first day: 13.2s of a 17s startup stall and
// 401ms of a 890ms steady-state stall, both inside this function. Same defect
// class as the rest of that sweep — cost that scales with agents merely
// existing. Measured at the live roster size: 2.85ms -> 0.21ms per sort, order
// identical.
// Compare two fixed-width ISO timestamps at MINUTE granularity without slicing
// them (a substring per comparison would reallocate ~2.5M short strings per
// liveness batch, which is the allocation pressure this whole change removes).
// 'YYYY-MM-DDTHH:MM' is the first 16 characters.
const ROSTER_MINUTE_CHARS = 16;
function compareIsoMinute(x, y) {
  if (x === y) return 0;
  for (let i = 0; i < ROSTER_MINUTE_CHARS; i += 1) {
    const cx = x.charCodeAt(i), cy = y.charCodeAt(i);
    // NaN from a short/empty string sorts last, matching the old `|| 0` floor.
    if (cx === cy) continue;
    if (Number.isNaN(cx)) return 1;
    if (Number.isNaN(cy)) return -1;
    return cx < cy ? 1 : -1;
  }
  return 0;
}

function compareAgentsForRoster(a, b) {
  const seen = compareIsoMinute(a.last_seen || '', b.last_seen || '');
  if (seen !== 0) return seen;
  const active = compareIsoMinute(a.last_active || '', b.last_active || '');
  if (active !== 0) return active;
  // Deterministic tiebreak so rows inside a minute bucket cannot swap places on
  // a re-render or a re-insert.
  const aId = a.id || '', bId = b.id || '';
  if (aId !== bId) return aId < bId ? 1 : -1;
  return 0;
}

function astLiteral(ast) {
  return ast && ast.t === 'lit' ? ast.v : null;
}

function serializePrettyName(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

// Clears the fields that belong to the durable daemon-route projection, not to
// the mutable agents row. The flat seat_* fields are what runtime routing reads.
function withoutProtectedAgentFields(agent) {
  if (!agent) return agent;
  const next = { ...agent };
  next.route_present = false;
  next.route_daemon_key = null;
  return next;
}

function parsePrettyName(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try { return JSON.parse(trimmed); } catch { return value; }
  }
  return value;
}

// Lowercase roman numerals for the friendly-name rotation suffixes
// (`chief-pa-iii`, `chief-pa-iv`, …). Standard subtractive forms; the rotation
// only asks for 3..99.
const ROMAN_LOWER_TABLE = [[100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
function romanNumeralLower(n) {
  let out = '';
  for (const [value, numeral] of ROMAN_LOWER_TABLE) {
    while (n >= value) { out += numeral; n -= value; }
  }
  return out;
}

// `*chief[2]` counts OCCUPANTS of the seat, so the position indexes agents and
// not the spans they hold: one agent that held a name across two intervals is
// the second occupant once, never the second and the third. Slice the distinct
// ids in order, then keep every span belonging to the ids that survived.
function selectAgentSpanRange(spans, selector) {
  if (selector.position == null && !selector.range) return spans;
  const ids = [];
  for (const span of spans) if (!ids.includes(span.id)) ids.push(span.id);
  let kept;
  if (selector.position != null) {
    const idx = Math.max(0, Number(selector.position) - 1);
    kept = ids[idx] ? [ids[idx]] : [];
  } else {
    const from = selector.range.from == null ? 0 : Math.max(0, Number(selector.range.from) - 1);
    const to = selector.range.to == null ? undefined : Math.max(from, Number(selector.range.to));
    kept = ids.slice(from, to);
  }
  const keptIds = new Set(kept);
  return spans.filter(span => keptIds.has(span.id));
}

function rankUnifiedSearchRows(rows, { terms = [], query = '', explicitActivitySearch = false } = {}) {
  const normalizedQuery = String(query || '').trim().toLowerCase();
  const normalizedTerms = terms.map(t => String(t || '').toLowerCase()).filter(Boolean);
  return rows
    .map((row, index) => {
      const text = `${row.snippet || ''}\n${row.text || ''}`.toLowerCase();
      const rank = Number(row.ftsRank || 0);
      let score = -rank;

      if (row.source === 'fleet') score += 30;
      if (row.source === 'session') score += 10;

      if (row.type === 'chat') score += 90;
      else if (row.type === 'delegate' || row.type === 'report') score += 75;
      else if (row.type === 'task_update' || row.type === 'task_done') score += 55;
      else if (row.type === 'activity') score += explicitActivitySearch ? 15 : -1000;

      if (normalizedQuery && text.includes(normalizedQuery)) score += 300;
      let matchedTerms = 0;
      for (const term of normalizedTerms) {
        if (text.includes(term)) {
          matchedTerms++;
          score += 25;
        }
      }
      if (normalizedTerms.length > 0 && matchedTerms === normalizedTerms.length) score += 150;
      score += matchedTerms * matchedTerms;

      return { row, index, score };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const tc = (b.row.timestamp ?? '').localeCompare(a.row.timestamp ?? '');
      return tc || a.index - b.index;
    })
    .map(x => x.row);
}

function parseSearchTextExpression(query) {
  const raw = String(query || '');
  if (!/[|!()]/.test(raw)) return null;
  return parseUnifiedFilter(raw, { sort: 'message' });
}

function collectTextExpressionTerms(ast, { includeNegated = false } = {}) {
  const terms = [];
  collectTextExpressionTermsInto(ast, terms, false, includeNegated);
  return [...new Set(terms)];
}

function collectTextExpressionTermsInto(ast, terms, negated, includeNegated) {
  if (!ast) return;
  switch (ast.t) {
    case 'lit':
      if (!negated || includeNegated) terms.push(String(ast.v || ''));
      return;
    case 'not':
      collectTextExpressionTermsInto(ast.x, terms, !negated, includeNegated);
      return;
    case 'and':
    case 'or':
      collectTextExpressionTermsInto(ast.l, terms, negated, includeNegated);
      collectTextExpressionTermsInto(ast.r, terms, negated, includeNegated);
  }
}

function textExpressionMatches(ast, text) {
  if (!ast) return true;
  const haystack = String(text || '').toLowerCase();
  switch (ast.t) {
    case 'lit': return haystack.includes(String(ast.v || '').toLowerCase());
    case 'and': return textExpressionMatches(ast.l, haystack) && textExpressionMatches(ast.r, haystack);
    case 'or': return textExpressionMatches(ast.l, haystack) || textExpressionMatches(ast.r, haystack);
    case 'not': return !textExpressionMatches(ast.x, haystack);
    default: return false;
  }
}

function textMatchesSearchExpression(row, textExpression) {
  if (!textExpression) return true;
  const text = [
    row?.text || '',
    row?.snippet || '',
  ].join('\n');
  return textExpressionMatches(textExpression, text);
}

// Virtual labels emitted by the DNF chat-routing resolver based on liveness
// state. A friendly_name or label that equals one of these would silently
// shadow the routing category. Single source of truth: shared/fleet-labels.mjs
// (statusLabels), re-exported here for the name-collision checks.
export { PSEUDO_LABELS };

// A daemon redelivers an envelope it did not see acked, so the ledger has to
// outlive a reconnect -- but not a week of them. Env-overridable; days, because
// that is the unit the decision is made in.
// `activity_events_fts` indexes tool-call exhaust — text plus `tool`,
// `description`, `command` — and nothing ever swept it. Measured on the live
// database 2026-08-18: 1,092,963 activity events, 603,124 of them older than 30
// days, in a 1.03 GB index that every activity search walks (measured at 273-698ms).
//
// Conversation and transcripts are deliberately NOT pruned with it, and that is
// the whole shape of this decision. `events_fts` is external-content over
// `events`, so dropping entries there makes search silently stop finding
// messages that are still present; and `session_entries` cannot be re-indexed
// after deletion, because the JSONL ingester keeps a per-file {inode, offset}
// cursor and only ever forwards new bytes. Nothing anyone said stops being
// findable — only old tool calls do.
//
// Backlog drains at batch/interval: 2,000 per minute clears 603k in about five
// hours, then tracks. Both are env-tunable without a deploy.
const ACTIVITY_FTS_RETENTION_DAYS = envNumber('TLDA_ACTIVITY_FTS_RETENTION_DAYS', 30)
const ACTIVITY_FTS_PRUNE_BATCH_MAX = envNumber('TLDA_ACTIVITY_FTS_PRUNE_BATCH_MAX', 2000)

// { at, text } of the refusal that left an agent at its usage limit, or null.
function usageLimitFromJson(json) {
  if (!json) return null
  let limit
  try { limit = JSON.parse(json) } catch { return null }
  return isUsageLimitRefusal('activity', { tool: '_text' }, limit?.text) ? { at: limit.at, text: limit.text } : null
}

export class FleetStore {
  constructor(dbPath, options = {}) {
    dbPath = dbPath || DB_PATH;
    const readonly = options.readonly === true;
    // Ensure directory exists
    const dir = path.dirname(dbPath);
    if (!readonly && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    // The file this store actually opened, as a plain property rather than
    // something read back off the connection. Diagnostics compare it against
    // the configured path to catch a store pointed at the wrong database, and
    // the connection is not reachable from the main thread once this store
    // runs on a worker — FleetStoreClient carries the same property.
    this.dbPath = dbPath;
    this.db = new Database(dbPath, readonly ? { readonly: true, fileMustExist: true } : undefined);
    // Slow-query logger: any .all()/.get() >= TLDA_SLOWQUERY_MS (default 25ms)
    // logs its SQL + duration + rowcount to [slowquery] in server.log. Installed
    // before any statement is prepared so it covers every query. Kept permanently
    // — these logs are how we catch event-loop-blocking scans.
    {
      const SLOW_MS = Number(process.env.TLDA_SLOWQUERY_MS || 25);
      const _origPrepare = this.db.prepare.bind(this.db);
      this.db.prepare = (sql) => {
        const stmt = _origPrepare(sql);
        for (const m of ['all', 'get']) {
          const orig = stmt[m].bind(stmt);
          stmt[m] = (...args) => {
            const t = process.hrtime.bigint();
            const r = orig(...args);
            const ms = Number(process.hrtime.bigint() - t) / 1e6;
            if (ms >= SLOW_MS) {
              const flat = String(sql).replace(/\s+/g, ' ').trim().slice(0, 200);
              const n = Array.isArray(r) ? r.length : (r ? 1 : 0);
              const context = this._activeSearchContext || null;
              const contextText = context ? ` request=${context.requestId} caller=${context.caller || 'unknown'} surface=${context.surface || 'unknown'}` : '';
              console.warn(`[slowquery] ${ms.toFixed(0)}ms rows=${n}${contextText} :: ${flat}`);
              // Also append to a file. stdout alone means this is only readable by
              // whoever happens to be tailing `fly logs` at the moment it fires --
              // there is no server.log on the Fly machine, and the log buffer rolls
              // in minutes. Two agents chasing a 1.5s query both lost it to the
              // rolled window on the same night. An instrument that requires a
              // witness is a stakeout, not an instrument.
              appendSlowQueryLine({ ts: new Date().toISOString(), ms: Number(ms.toFixed(1)), rows: n, sql: flat, context });
            }
            return r;
          };
        }
        return stmt;
      };
    }
    // WAL is a persistent property of the file. The server uses this store
    // through FleetStoreClient, so slow SQLite work stays on the store worker
    // rather than the server event loop. NORMAL is durable across an app crash;
    // only a power loss can lose the last txn, never corrupts.
    if (!readonly) {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
    }
    // The dominant cost of a read here is I/O, not the query plan: identical
    // SQL returning identical rows has spanned 1,575x (113ms to 178s). Measured
    // on the live file 2026-07-26: a 16MB page cache against a 29.2GB database,
    // mmap off. Both defaults, neither chosen.
    //
    // 256MB of cache on a 4GB machine, and 1GB of mmap so hot pages are read
    // through the page table instead of copied per query. Sized to leave room
    // for the Node heap; raise deliberately with a measurement, not by feel.
    this.db.pragma('cache_size = -262144');
    this.db.pragma('mmap_size = 1073741824');
    // Keep the WAL from growing without bound. Both live WALs reached ~1GB —
    // roughly 250x the checkpoint target — before being truncated by hand.
    if (!readonly) {
      this.db.pragma('wal_autocheckpoint = 1000');
      this.db.pragma('journal_size_limit = 67108864');
    }
    // This connection is normally the only one, so it never contends. The one
    // exception is bin/build-session-history-index.mjs, which takes the write
    // lock for the tens of seconds a CREATE INDEX over session_entries costs on
    // a 10.6GB file. better-sqlite3 defaults to a 5s busy timeout, so without
    // this a write landing during that build throws SQLITE_BUSY instead of
    // waiting for a lock it is going to get. Reads are unaffected either way —
    // WAL readers do not block on a writer.
    this.db.pragma('busy_timeout = 120000');
    if (!readonly) this._createTables();
    this._prepareStatements();
    this._closed = false;
    this._runtimeStatusByAgent = new Map();
    if (!readonly) this._initAgentRegistry();
    this._wiretapCache = null;
    this._resolvableWiretapCache = null;
    this._lastTransportOperationPruneAt = 0;
    if (!readonly) {
      this._backfillDefaultSubscriptions();
      this._backfillDefaultSubscriptionsV2();
      this._backfillDefaultSubscriptionsV3();
      this._backfillSelfSubscriptions();
      this._markMintSlotsMandatory();
      this._backfillNameHistory();
      this._backfillAgentModels();
      this._indexChatMarkedEvents();
    }
    // The maintenance-built partial index for standing sync warnings, noticed
    // once at open: present means the lookup pins it, absent means it walks.
    // The store never builds it — that scan belongs to the maintenance
    // window, not to startup. A restart (every deploy restarts) picks up an
    // index maintenance created while this process was running.
    this._hasStandingSyncWarningIndex = !!this.db.prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_standing_sync_warning'`
    ).get();
    this._listeners = []; // SSE broadcast callbacks
    this._taskDocMaterializer = !readonly && options.taskDoc === true && process.env.TLDA_TASK_DOC_DISABLE !== '1'
      ? createTaskDocMaterializer({ fleetStore: this, ...(options.taskDocOptions || {}) })
      : null;

  }

  // Await a write, resolving to { lastInsertRowid, changes }. Used where the
  // caller needs the row id (share) or the constraint error.
  _wAwait(stmtOrSql, params) {
    const stmt = typeof stmtOrSql === 'string' ? this.db.prepare(stmtOrSql) : stmtOrSql;
    return stmt.run(...statementArgs(params));
  }

  _wBatchAwait(ops) {
    const tx = this.db.transaction(() => {
      const results = [];
      for (const op of ops) {
        const stmt = typeof op.stmtOrSql === 'string' ? this.db.prepare(op.stmtOrSql) : op.stmtOrSql;
        results.push(stmt.run(...statementArgs(op.params)));
      }
      return results;
    });
    return tx();
  }

  _createTables() {
    // ---- unread → recipients (must precede CREATE TABLE recipients) ----
    // The old `unread` table was already one row per recipient and already held
    // several rows per event for CC and wiretap recipients. Group send promotes
    // it to the authoritative recipient set rather than introducing a second
    // table with the same shape, so this is a rename, not a data move.
    const tableExists = (name) => !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(name);
    if (tableExists('unread') && !tableExists('recipients')) {
      this.db.exec(`
        ALTER TABLE unread RENAME TO recipients;
        ALTER TABLE recipients RENAME COLUMN to_id TO agent_id;
        ALTER TABLE recipients ADD COLUMN timestamp TEXT;
      `);
      this.db.exec('DROP INDEX IF EXISTS idx_unread_to');
      this.db.exec('DROP INDEX IF EXISTS idx_unread_unread');
    }

    this.db.exec(`
      -- Core event table: every share() writes one row here
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,           -- chat, delegate, task_done, task_update, report, register, lifecycle
        timestamp TEXT NOT NULL,
        from_id TEXT,                 -- sender agent ID
        text TEXT,                    -- message text / description
        metadata TEXT,                -- JSON blob for type-specific data
        task_id TEXT,                 -- associated task ID (for delegate, task_done, task_update, report)
        agent_id TEXT                 -- subject agent (for register, lifecycle)
      );

      CREATE INDEX IF NOT EXISTS idx_events_type ON events(type, timestamp DESC);
      -- The polling reads -- WHERE type = ? AND id > ? ORDER BY id ASC LIMIT ?,
      -- in routes/fleet.mjs and the fleet WS events handler -- cannot use the
      -- index above: it is ordered by timestamp, so id can only be filtered
      -- after the fact and the whole type has to be read and re-sorted. Cost
      -- grows with total history. This one answers those queries directly.
      CREATE INDEX IF NOT EXISTS idx_events_type_id ON events(type, id);
      CREATE INDEX IF NOT EXISTS idx_events_ts ON events(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_events_from ON events(from_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
      CREATE INDEX IF NOT EXISTS idx_events_agent ON events(agent_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_events_chat_client_temp_id
        ON events(json_extract(metadata, '$.client_temp_id'), id)
        WHERE type = 'chat';
      -- Materialization amends inherit a chat's client_temp_id and metadata;
      -- they are render updates, not a second authored request. Keep historical
      -- copies intact while enforcing one event per authored request.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_events_authored_request_key
        ON events(json_extract(metadata, '$.client_request_key'))
        WHERE (type = 'chat' OR (type = 'amend' AND json_extract(metadata, '$.client_temp_id') IS NULL))
          AND json_extract(metadata, '$.client_request_key') IS NOT NULL;
      DROP INDEX IF EXISTS idx_events_chat_request_key;
      CREATE INDEX IF NOT EXISTS idx_events_operation_id
        ON events(json_extract(metadata, '$.client_operation_id'), type, id)
        WHERE type IN ('report', 'chat', 'task_done');
      CREATE INDEX IF NOT EXISTS idx_events_delegate_operation_id
        ON events(json_extract(metadata, '$.client_operation_id'), id)
        WHERE type = 'delegate';
      CREATE INDEX IF NOT EXISTS idx_events_activity_operation_id
        ON events(json_extract(metadata, '$.client_operation_id'), id)
        WHERE type = 'activity';
      CREATE TABLE IF NOT EXISTS transport_operations (
        operation_id TEXT PRIMARY KEY,
        operation_type TEXT NOT NULL,
        delivery_class TEXT NOT NULL CHECK (delivery_class IN ('durable', 'ephemeral')),
        sender TEXT,
        destination TEXT,
        parent_operation_id TEXT,
        created_at TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL CHECK (status IN ('accepted', 'completed', 'failed')),
        terminal_kind TEXT CHECK (terminal_kind IN ('result', 'error')),
        terminal_payload TEXT,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_transport_operations_parent
        ON transport_operations(parent_operation_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_transport_operations_terminal_retention
        ON transport_operations(status, completed_at);
      CREATE INDEX IF NOT EXISTS idx_transport_operations_accepted_retention
        ON transport_operations(status, created_at);
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        text,
        content='events',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS activity_events_fts USING fts5(
        text,
        content='events',
        content_rowid='id',
        tokenize='trigram'
      );
      DROP TRIGGER IF EXISTS events_ai;
      DROP TRIGGER IF EXISTS events_ad;
      DROP TRIGGER IF EXISTS events_au;
      CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(rowid, text) VALUES (
          new.id,
          CASE WHEN new.type = 'activity' THEN '' ELSE new.text END
        );
        INSERT INTO activity_events_fts(rowid, text)
        SELECT
          new.id,
          trim(
            coalesce(new.text, '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.tool'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.description'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.input.description'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.arg'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.input.command'), '')
          )
        WHERE new.type = 'activity';
      END;
      CREATE TRIGGER events_ad AFTER DELETE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, text) VALUES(
          'delete',
          old.id,
          CASE WHEN old.type = 'activity' THEN '' ELSE old.text END
        );
        INSERT INTO activity_events_fts(activity_events_fts, rowid, text)
        SELECT
          'delete',
          old.id,
          trim(
            coalesce(old.text, '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.tool'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.description'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.input.description'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.arg'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.input.command'), '')
          )
        WHERE old.type = 'activity';
      END;
      CREATE TRIGGER events_au AFTER UPDATE OF type, text, metadata ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, text) VALUES(
          'delete',
          old.id,
          CASE WHEN old.type = 'activity' THEN '' ELSE old.text END
        );
        INSERT INTO activity_events_fts(activity_events_fts, rowid, text)
        SELECT
          'delete',
          old.id,
          trim(
            coalesce(old.text, '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.tool'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.description'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.input.description'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.arg'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.input.command'), '')
          )
        WHERE old.type = 'activity';
        INSERT INTO events_fts(rowid, text) VALUES (
          new.id,
          CASE WHEN new.type = 'activity' THEN '' ELSE new.text END
        );
        INSERT INTO activity_events_fts(rowid, text)
        SELECT
          new.id,
          trim(
            coalesce(new.text, '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.tool'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.description'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.input.description'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.arg'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.input.command'), '')
          )
        WHERE new.type = 'activity';
      END;

      -- Materialized agent state (cache, rebuilt from events)
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        parent_agent_id TEXT,
        friendly_name TEXT,
        pretty_name TEXT,              -- JSON string/array or plain string, display-only
        labels TEXT,                  -- JSON array
        registered_at TEXT,
        last_seen TEXT,
        dead INTEGER DEFAULT 0,
        human INTEGER DEFAULT 0,
        is_manager INTEGER DEFAULT 0,
        metadata TEXT                 -- JSON blob for extra fields
      );

      CREATE TABLE IF NOT EXISTS agent_daemon_routes (
        agent_id TEXT PRIMARY KEY,
        daemon_key TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS native_subagent_notifications (
        event_id INTEGER PRIMARY KEY,
        parent_agent_id TEXT NOT NULL,
        child_agent_id TEXT NOT NULL,
        sender_agent_id TEXT,
        created_at TEXT NOT NULL,
        acknowledged_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_native_subagent_notifications_parent_pending
        ON native_subagent_notifications(parent_agent_id, acknowledged_at, event_id);

      -- MCP transport subscriptions only. Mail stays in events/recipients.
      CREATE TABLE IF NOT EXISTS hosted_event_subscriptions (
        id TEXT PRIMARY KEY,
        recipient_id TEXT NOT NULL,
        binding_key TEXT NOT NULL,
        record_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hosted_owner_labels (
        namespace TEXT NOT NULL, owner TEXT NOT NULL, selector_hash TEXT NOT NULL,
        recipient_id TEXT NOT NULL UNIQUE, template_json TEXT NOT NULL,
        created_at TEXT NOT NULL, revoked_at TEXT,
        PRIMARY KEY(namespace, owner, selector_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_hosted_event_subscriptions_recipient
        ON hosted_event_subscriptions(recipient_id, binding_key);

      -- Task state. THE RECORD, not a cache: nothing rebuilds this table from
      -- events, so a column lost here is lost -- success_criteria, blocked_by,
      -- metadata and the timestamps have no other copy. Transitions are
      -- additionally recorded as task_update events (_insertTaskStateEvent), but
      -- those carry the transition, not the row.
      --
      -- NOTHING DELETES A ROW HERE. A task that is no longer current is marked
      -- status = 'retracted', which every active-task query and both partial
      -- indexes below already exclude. It said "cache, rebuilt from events" for
      -- as long as git can see, and under that false claim removeTask() and
      -- pruneDoneTasks() hard-deleted rows; both are gone.
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        description TEXT,
        message TEXT,
        delegated_by TEXT,
        delegated_at TEXT,
        status TEXT DEFAULT 'pending', -- pending, blocked, working, idle, done
        acknowledged INTEGER DEFAULT 0,
        completed_at TEXT,
        last_checked TEXT,
        updated_at TEXT,
        blocked_by TEXT,              -- JSON array of task IDs
        success_criteria TEXT,        -- JSON array
        reported INTEGER DEFAULT 0,
        synthetic INTEGER DEFAULT 0,
        metadata TEXT                 -- JSON blob for extra fields
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_agent ON tasks(agent, status);
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      -- Partial index for the frequent active-tasks list (status != 'done' can't
      -- use idx_tasks_status; this serves the scan + ORDER BY index-only).
      CREATE INDEX IF NOT EXISTS idx_tasks_active ON tasks(delegated_at DESC) WHERE status != 'done';
      CREATE INDEX IF NOT EXISTS idx_tasks_active_live ON tasks(delegated_at DESC, id DESC) WHERE status NOT IN ('done', 'retracted');
      CREATE INDEX IF NOT EXISTS idx_tasks_agent_active_live ON tasks(agent, delegated_at DESC) WHERE status NOT IN ('done', 'retracted');

      -- Who an event went to. One row per recipient, so a single event addressed
      -- to a group is one events row and N rows here — there is no primary
      -- recipient and no scalar recipient column to imply one. read is that
      -- recipient's own mailbox state; nobody else's read touches it.
      --
      -- This table is authoritative for recipient identity, not a discardable
      -- projection: a row is marked read, never deleted, because deleting it
      -- would erase the fact that the message was addressed to that agent.
      -- timestamp is a copy of the event's own timestamp, written once with the
      -- row and never updated (an amend writes a NEW event, it does not restamp
      -- one). It exists so a recipient-scoped history read can walk
      -- (agent_id, timestamp DESC) in index order and stop at LIMIT, exactly as
      -- idx_events_to allowed before. Without it the join has to materialize and
      -- temp-sort every row an id ever received — the whole-history scan that
      -- froze the event loop on high-volume ids and that idx_events_to existed
      -- to prevent.
      CREATE TABLE IF NOT EXISTS recipients (
        event_id INTEGER REFERENCES events(id),
        agent_id TEXT NOT NULL,
        timestamp TEXT,
        read INTEGER DEFAULT 0,
        PRIMARY KEY (event_id, agent_id)
      );

      CREATE INDEX IF NOT EXISTS idx_recipients_agent ON recipients(agent_id, read);
      CREATE INDEX IF NOT EXISTS idx_recipients_agent_ts ON recipients(agent_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_recipients_event ON recipients(event_id);

      -- Wiretaps: persistent message subscriptions.
      --
      -- Skip, 2026-08-19 05:40 EDT, on unsubscribing: "Oh, that's interesting.
      -- Yeah. Unsubscribing should mark". So ending one sets ended_at and the
      -- row stays -- the filter query has no other copy anywhere, and neither
      -- does the fact that the subscription ever existed. ended_at IS NULL means
      -- live, and every read below says so.
      CREATE TABLE IF NOT EXISTS wiretaps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,          -- who is listening
        filter TEXT NOT NULL,            -- JSON object: { from?: string[][], to?: string[][] }
        types TEXT,                      -- JSON array of event types to filter (null = all)
        created_at TEXT DEFAULT (datetime('now')),
        ended_at TEXT                    -- NULL = live; set once, never cleared
      );

      CREATE INDEX IF NOT EXISTS idx_wiretaps_agent ON wiretaps(agent_id);
      -- The live-only partial index on ended_at is NOT created here. On an
      -- existing database the CREATE TABLE above is a no-op, so ended_at does
      -- not exist yet -- it is added by the ALTER further down -- and a partial
      -- index on a column that is not there fails the whole open with
      -- SQLITE_ERROR. It is created after the ALTER instead. On a fresh
      -- database both orders work, which is exactly why every test passed.

      CREATE TABLE IF NOT EXISTS subscriptions (
        subscription_id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL,
        query TEXT NOT NULL,
        notification_policy TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        adapter TEXT NOT NULL,
        adapter_id INTEGER,
        ended_at TEXT                    -- NULL = live; set once, never cleared
      );

      CREATE INDEX IF NOT EXISTS idx_subscriptions_owner ON subscriptions(owner);
      -- Same as the wiretaps one above: the live-only partial index is created
      -- after the ALTER that adds ended_at, not here.

      -- Shared document metadata
      CREATE TABLE IF NOT EXISTS shared_docs (
        doc TEXT PRIMARY KEY,            -- document name (e.g. "fleet-data-design")
        path TEXT,                       -- source file path
        title TEXT,
        agent TEXT,                      -- who shared it
        ephemeral INTEGER DEFAULT 0,     -- 0/1
        shared_at TEXT,                  -- ISO timestamp
        updated_at TEXT                  -- ISO timestamp
      );

      -- QA system: config for QA agent fleet IDs
      CREATE TABLE IF NOT EXISTS qa_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      -- QA system: reports submitted by implementers
      CREATE TABLE IF NOT EXISTS qa_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,          -- who submitted
        task_type TEXT NOT NULL,         -- 'app' or 'math'
        fields TEXT NOT NULL,            -- JSON blob of report fields
        submitted_at TEXT NOT NULL,
        superseded INTEGER DEFAULT 0    -- 1 if replaced by a newer report
      );

      CREATE INDEX IF NOT EXISTS idx_qa_reports_task ON qa_reports(task_id, superseded);

      -- QA system: signatures from QA agents
      CREATE TABLE IF NOT EXISTS qa_signatures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        report_id INTEGER NOT NULL REFERENCES qa_reports(id),
        agent_id TEXT NOT NULL,          -- qa-haiku or qa-opus fleet ID
        verdict TEXT NOT NULL,           -- 'approved' or 'rejected'
        notes TEXT,
        signed_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_qa_signatures_task ON qa_signatures(task_id);
      CREATE INDEX IF NOT EXISTS idx_qa_signatures_report ON qa_signatures(report_id);
    `);

    // ---- User preferences (per fleet ID) ----
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS fleet_prefs (
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (user_id, key)
      );
      CREATE TABLE IF NOT EXISTS search_index_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      -- One row per one-shot data migration that has already run. A migration
      -- that reconciles state against an expectation must be able to tell
      -- "never had this" from "had it and removed it", and only a record of
      -- having run can tell those apart.
      CREATE TABLE IF NOT EXISTS store_migrations (
        name TEXT PRIMARY KEY,
        ran_at TEXT NOT NULL
      );
    `);

    // ---- Session JSONL text entries (for unified search) ----
    // Populated by the fleet-daemon as it watches active session JSONLs.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_session_entries_unique ON session_entries(session_id, timestamp, role);
      CREATE INDEX IF NOT EXISTS idx_session_entries_session ON session_entries(session_id);
      CREATE INDEX IF NOT EXISTS idx_session_entries_agent ON session_entries(agent_id, timestamp DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS session_entries_fts USING fts5(
        text,
        content='session_entries',
        content_rowid='id',
        tokenize='trigram'
      );
      CREATE TRIGGER IF NOT EXISTS session_entries_ai AFTER INSERT ON session_entries BEGIN
        INSERT INTO session_entries_fts(rowid, text) VALUES (new.id, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS session_entries_ad AFTER DELETE ON session_entries BEGIN
        INSERT INTO session_entries_fts(session_entries_fts, rowid, text) VALUES('delete', old.id, old.text);
      END;
    `);

    // Existing stores need an attended build with
    // bin/build-session-history-index.mjs <db> --amend-target. Building this
    // over retained event history here holds startup for minutes. Empty stores
    // can establish it immediately and maintain it as amendments arrive.
    if (!this.db.prepare('SELECT 1 FROM events LIMIT 1').get()) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_events_amend_target
        ON events(json_extract(metadata, '$.amends'), id DESC)
        WHERE type = 'amend'`);
      // A sender's events of one type, newest first, ending at the id
      // tiebreak the search reads order by. `idx_events_from` has no type
      // column, so `from_id = ? AND type = ?` walks every event that sender
      // ever wrote to find a sparse type: 12-21 s for `fleet:skip` /
      // `activity` on a 43.8 GB store, returning 0 rows (2026-11-15). Same
      // attended build as above for existing stores:
      // bin/build-session-history-index.mjs <db> --from-type.
      this.db.exec(FleetStore.FROM_TYPE_INDEX_SQL);
    }

    // ---- Migrations (idempotent) ----
    const agentCols = this.db.prepare("PRAGMA table_info(agents)").all();
    if (agentCols.some(c => c.name === 'tmux_session')) {
      this.db.exec("ALTER TABLE agents DROP COLUMN tmux_session");
    }
    if (!agentCols.some(c => c.name === 'pretty_name')) this.db.exec("ALTER TABLE agents ADD COLUMN pretty_name TEXT");
    if (!agentCols.some(c => c.name === 'parent_agent_id')) this.db.exec("ALTER TABLE agents ADD COLUMN parent_agent_id TEXT");
    this.db.exec("DROP TABLE IF EXISTS daemon_registry");
    this.db.exec("DROP TABLE IF EXISTS daemon_agent_bindings");
    this.db.exec("DROP TABLE IF EXISTS agent_cwd_segments");
    this.db.exec(`
      DROP TABLE IF EXISTS agent_seat_binding_obligations;
      DROP TABLE IF EXISTS agent_current_seats;
      DROP TABLE IF EXISTS agent_seats;
    `);
    this.db.exec(`
      DROP INDEX IF EXISTS idx_agents_machine;
      DROP INDEX IF EXISTS idx_agents_machine_alive;
      DROP INDEX IF EXISTS idx_agents_machine_env;
      DROP INDEX IF EXISTS idx_agents_machine_env_alive;
      DROP INDEX IF EXISTS idx_agents_daemon_key;
      DROP INDEX IF EXISTS idx_agents_cwd;
      DROP INDEX IF EXISTS idx_agents_cwd_trimmed;
    `);
    for (const column of ['cwd', 'session_id', 'session_ids', 'resume_id', 'machine_id', 'env_name', 'daemon_key']) {
      if (this.db.prepare('PRAGMA table_info(agents)').all().some(c => c.name === column)) {
        this.db.exec(`ALTER TABLE agents DROP COLUMN ${column}`);
      }
    }
    // ---- events.to_id → recipients rows (one-time) ----
    // Every historical event keeps exactly the one recipient it had, so nothing
    // in history retroactively becomes a group. Rows already in `recipients`
    // carry real read state and win (OR IGNORE); rows only reachable from
    // `to_id` are backfilled as READ. Backfilling them unread would resurface
    // the entire event history in every agent's inbox at once.
    const eventCols = this.db.prepare("PRAGMA table_info(events)").all();
    if (eventCols.some(c => c.name === 'to_id')) {
      this.db.exec(`
        INSERT OR IGNORE INTO recipients (event_id, agent_id, timestamp, read)
        SELECT id, to_id, timestamp, 1 FROM events WHERE to_id IS NOT NULL;
        -- Rows that predate the rename carry no sort key yet.
        UPDATE recipients SET timestamp = (SELECT timestamp FROM events WHERE events.id = recipients.event_id)
        WHERE timestamp IS NULL;
      `);
      // DROP COLUMN rewrites the table and refuses while an index references it.
      this.db.exec('DROP INDEX IF EXISTS idx_events_to');
      this.db.exec('ALTER TABLE events DROP COLUMN to_id');
    }

    // A mandatory subscription is a slot an agent cannot delete — it can turn the
    // level down to `hold` and go silent, but the row stays, so there is always
    // something to look at when asking why a message did not land. A missing row
    // cannot be diagnosed; a row set to `hold` can, and today was a whole day of
    // the first kind.
    //
    // Enforced by the triggers below rather than by a check in the removal path,
    // for the same reason the living-name rule is a partial unique index: a code
    // check drifts, and there is more than one way to reach a removal.
    const subscriptionCols = this.db.prepare("PRAGMA table_info(subscriptions)").all();
    if (!subscriptionCols.some(c => c.name === 'mandatory')) {
      this.db.exec("ALTER TABLE subscriptions ADD COLUMN mandatory INTEGER DEFAULT 0");
    }
    if (!subscriptionCols.some(c => c.name === 'ended_at')) {
      this.db.exec("ALTER TABLE subscriptions ADD COLUMN ended_at TEXT");
    }
    const wiretapCols = this.db.prepare("PRAGMA table_info(wiretaps)").all();
    if (!wiretapCols.some(c => c.name === 'ended_at')) {
      this.db.exec("ALTER TABLE wiretaps ADD COLUMN ended_at TEXT");
    }
    // An owner label follows the ChatGPT account (openai/subject) that uses it,
    // not one conversation. A row enrolled before this records its account the
    // first time its own conversation calls with one. One account, one label.
    if (!this.db.prepare("PRAGMA table_info(hosted_owner_labels)").all().some(c => c.name === 'account_hash')) {
      this.db.exec("ALTER TABLE hosted_owner_labels ADD COLUMN account_hash TEXT");
    }
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_hosted_owner_labels_account
      ON hosted_owner_labels(namespace, owner, account_hash) WHERE account_hash IS NOT NULL`);
    // Dropped rather than left to `IF NOT EXISTS`, because the thing being
    // changed IS the message body: an existing database keeps whatever text the
    // trigger was created with, so editing the string above without this is
    // inert everywhere it matters and correct only on a fresh db. Both messages
    // used to end "set its policy to hold instead" and name no way to do it —
    // there was no way; nothing in this codebase set a subscription's policy
    // until `subscription(operation: "policy")`. A remedy nobody can act on
    // reads as the reader's failure to find it, and it cost a chief of staff an
    // evening on 2026-08-22.
    this.db.exec('DROP TRIGGER IF EXISTS trg_subscriptions_mandatory_undeletable');
    this.db.exec('DROP TRIGGER IF EXISTS trg_subscriptions_mandatory_unendable');
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_subscriptions_mandatory_undeletable
      BEFORE DELETE ON subscriptions
      WHEN OLD.mandatory = 1
      BEGIN
        SELECT RAISE(ABORT, 'mandatory subscription cannot be removed — subscription(operation: "policy", id, policy: "hold") instead');
      END;
    `);
    // The delete trigger above is now the guard on a path nothing takes, so on
    // its own it would silently stop protecting anything: unsubscribing marks,
    // and an UPDATE is not a DELETE. This is the same guard on the path that is
    // actually taken. Both stay -- the delete one because the table can still be
    // reached by hand, this one because it is the live route.
    // Mandatory means an agent cannot opt itself out of traffic it is required
    // to receive. It never meant the subscription outlives its owner, but the
    // trigger could only see the row, so a dead agent's mandatory subscription
    // was immortal -- and undeliverable, since the owner is gone. Measured on
    // live, 2026-09-12: 12,292 of the 22,770 remaining live subscriptions were
    // exactly that, over half, every one of them walked on every event.
    //
    // Skip, 2026-09-12: "mandatory subscriptions have to be endable at death.
    // that constraint is also expressable yes?" It is, and it belongs here
    // rather than in application code for the same reason the singleton-name
    // index does -- a check beside the schema drifts from it, and the schema is
    // the one that wins. It has to be a trigger rather than a CHECK on two
    // counts: CHECK cannot hold a subquery, so it cannot see the owner's row at
    // all, and it cannot see the old-to-new transition, which is the rule.
    //
    // This also repaired `markDead`, which ends an agent's subscriptions in one
    // transaction: before this, the first mandatory row aborted the whole
    // statement, so killing an agent that held one failed outright.
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_subscriptions_mandatory_unendable
      BEFORE UPDATE OF ended_at ON subscriptions
      WHEN OLD.mandatory = 1 AND OLD.ended_at IS NULL AND NEW.ended_at IS NOT NULL
        AND COALESCE((SELECT dead FROM agents WHERE id = OLD.owner), 0) = 0
      BEGIN
        SELECT RAISE(ABORT, 'mandatory subscription cannot be removed while its owner is alive — subscription(operation: "policy", id, policy: "hold") instead');
      END;
    `);
    // No subscription and no wiretap is live for a dead agent. Skip, 2026-09-12:
    // "shall we also add a check that no sub is live for a dead agent?"
    //
    // It lives on `agents` rather than inside `markDead` so that the invariant
    // holds for every writer that sets the flag, not for the one code path that
    // remembered to clean up. That is the same reasoning as the singleton-name
    // index: a rule beside the schema drifts from it, and the schema wins.
    //
    // Dropped and recreated for the reason the mandatory triggers are: an
    // existing database keeps the text it was created with.
    //
    // Two things established by probe rather than assumed. `recursive_triggers`
    // is 0 by default, so the mandatory guard does not fire on this trigger's
    // write at all; and were it ever turned on, the guard reads the owner as
    // already dead here and stays quiet. Correct either way, which is the point
    // of checking -- relying on the pragma would reverse silently if it moved.
    //
    // The timestamp is written in the same shape `new Date().toISOString()`
    // produces. `datetime('now')` yields "YYYY-MM-DD HH:MM:SS", and a column
    // holding two formats compares wrong in ways nothing announces.
    this.db.exec('DROP TRIGGER IF EXISTS trg_agents_death_ends_subscriptions');
    this.db.exec('DROP TRIGGER IF EXISTS trg_agents_death_ends_wiretaps');
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_agents_death_ends_subscriptions
      AFTER UPDATE OF dead ON agents
      WHEN NEW.dead = 1 AND COALESCE(OLD.dead, 0) = 0
      BEGIN
        UPDATE subscriptions
           SET ended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE owner = NEW.id AND ended_at IS NULL;
      END;
    `);
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_agents_death_ends_wiretaps
      AFTER UPDATE OF dead ON agents
      WHEN NEW.dead = 1 AND COALESCE(OLD.dead, 0) = 0
      BEGIN
        UPDATE wiretaps
           SET ended_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE agent_id = NEW.id AND ended_at IS NULL;
      END;
    `);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_subscriptions_owner_live
        ON subscriptions(owner) WHERE ended_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_wiretaps_agent_live
        ON wiretaps(agent_id) WHERE ended_at IS NULL;
    `);

    const taskCols = this.db.prepare("PRAGMA table_info(tasks)").all();
    if (!taskCols.some(c => c.name === 'updated_at')) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN updated_at TEXT");
      this.db.exec("UPDATE tasks SET updated_at = COALESCE(completed_at, last_checked, delegated_at) WHERE updated_at IS NULL");
    }

    // The deferral timestamp is metadata.at; rows written before the rename
    // carry notify_at. No dual read anywhere, so a row that still holds the old
    // key reads as "never deferred" — move it. The WHERE clause is the idempotency:
    // once renamed, no row matches.
    this.db.exec(`
      UPDATE tasks
      SET metadata = json_remove(json_set(metadata, '$.at', json_extract(metadata, '$.notify_at')), '$.notify_at')
      WHERE json_valid(metadata) AND json_extract(metadata, '$.notify_at') IS NOT NULL
    `);

    // Add lineage columns to agents if missing
    if (!agentCols.some(c => c.name === 'lineage_id')) {
      this.db.exec("ALTER TABLE agents ADD COLUMN lineage_id TEXT");
    }

    // last_active = most recent event timestamp where the agent is sender
    // (the one-time backfill below also counted recipients). Maintained incrementally on every event insert (see share())
    // so the agents-list query is a plain indexed read and NEVER scans the
    // ~400k-row events table — the correlated/grouped scan it replaced pinned
    // the event loop for tens of seconds under load.
    if (!agentCols.some(c => c.name === 'last_active')) {
      this.db.exec("ALTER TABLE agents ADD COLUMN last_active TEXT");
      // One-time backfill from existing events (single indexed pass).
      this.db.exec(`
        UPDATE agents SET last_active = la.la FROM (
          SELECT id, MAX(ts) AS la FROM (
            SELECT from_id AS id, MAX(timestamp) AS ts FROM events WHERE from_id IS NOT NULL GROUP BY from_id
            UNION ALL
            SELECT agent_id AS id, MAX(timestamp) AS ts FROM recipients WHERE agent_id IS NOT NULL GROUP BY agent_id
          ) GROUP BY id
        ) AS la WHERE agents.id = la.id
      `);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(parent_agent_id, dead, last_active)");

    // Lineage tables
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS lineages (
        id TEXT PRIMARY KEY,
        friendly_name TEXT UNIQUE,
        labels TEXT,
        created_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_agents_lineage ON agents(lineage_id);

      -- Stack model (source of truth for lineage membership). A lineage is an
      -- explicit stack of agents; stack_index 0 = current/top holder. Phase is
      -- NOT stored — position is. Todd owns the position→name pretty-printing and
      -- applies exact names via renameAgentFriendlyName(). The server stores
      -- opaque positions and never interprets a name. Full history is retained
      -- (active=0 rows) so search can answer "every id ever on this stack",
      -- including swapped-out occupants.
      CREATE TABLE IF NOT EXISTS lineage_stack_entries (
        lineage_id TEXT NOT NULL,
        fleet_id TEXT NOT NULL,
        stack_index INTEGER NOT NULL,      -- 0 = top/current holder
        active INTEGER NOT NULL DEFAULT 1, -- 1 = live stack member, 0 = historical
        entered_at INTEGER NOT NULL,
        exited_at INTEGER,
        entry_reason TEXT,                 -- push-new, push-existing, pop, adopt, swap, migration
        replaced_by TEXT,
        metadata TEXT,
        PRIMARY KEY (lineage_id, fleet_id, entered_at)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_lineage_stack_active_pos
        ON lineage_stack_entries(lineage_id, stack_index) WHERE active = 1;
      CREATE INDEX IF NOT EXISTS idx_lineage_stack_fleet
        ON lineage_stack_entries(fleet_id, active, stack_index);
      CREATE INDEX IF NOT EXISTS idx_lineage_stack_lineage_active
        ON lineage_stack_entries(lineage_id, active, stack_index);
    `);

    // One-way cutover from the retired phase tables. This runs only when an
    // older database still has them, copies their history into the stack, then
    // deletes the old schema. Runtime lineage behavior never reads phase data.
    const hasPhaseLog = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='lineage_phase_log'"
    ).get();
    if (hasPhaseLog) {
      const position = new Map([['dawn', 0], ['day', 1], ['dusk', 2], ['night', 3]]);
      const rows = this.db.prepare(
        'SELECT lineage_id, fleet_id, phase, entered_at, exited_at FROM lineage_phase_log ORDER BY entered_at'
      ).all();
      const insertHistory = this.db.prepare(`
        INSERT OR IGNORE INTO lineage_stack_entries
          (lineage_id, fleet_id, stack_index, active, entered_at, exited_at, entry_reason)
        VALUES (?, ?, ?, 0, ?, ?, 'phase-cutover')
      `);
      const latestActive = new Map();
      this.db.transaction(() => {
        for (const row of rows) {
          const stackIndex = position.get(row.phase);
          if (stackIndex == null) continue;
          insertHistory.run(row.lineage_id, row.fleet_id, stackIndex, row.entered_at, row.exited_at);
          if (row.exited_at == null) latestActive.set(`${row.lineage_id}:${stackIndex}`, row);
        }
        const insertActive = this.db.prepare(`
          INSERT OR IGNORE INTO lineage_stack_entries
            (lineage_id, fleet_id, stack_index, active, entered_at, entry_reason)
          VALUES (?, ?, ?, 1, ?, 'phase-cutover')
        `);
        for (const row of latestActive.values()) {
          insertActive.run(row.lineage_id, row.fleet_id, position.get(row.phase), Date.now());
        }
      })();
      this.db.exec('DROP TABLE lineage_phase_log');
    }
    const currentAgentCols = this.db.prepare("PRAGMA table_info(agents)").all();
    if (currentAgentCols.some(c => c.name === 'phase')) this.db.exec('ALTER TABLE agents DROP COLUMN phase');

    // Dedupe + enforce unique friendly_name among live agents.
    // Step 1: resolve existing duplicates — keep the most-recently-seen, mark the rest dead.
    const dupes = this.db.prepare(`
      SELECT friendly_name, COUNT(*) AS cnt FROM agents
      WHERE dead = 0 AND friendly_name IS NOT NULL
      GROUP BY friendly_name HAVING cnt > 1
    `).all();
    if (dupes.length > 0) {
      // A name collision RENAMES the loser. It does not kill it.
      //
      // Skip: "Nothing should kill an agent, ever, other than a manual
      // operation" and "the name rotation doesn't kill an agent — it wipes
      // their name, but it doesn't kill them."
      //
      // This used to mark every duplicate `dead = 1`, ordered by `last_seen`,
      // so the quieter of two live agents was killed at startup for the crime
      // of sharing a name — the duplicate-chief failure. Death was being used
      // as the mechanism for freeing a name, because the live-name unique index
      // only covers `dead = 0`. Rotating the name frees it just as well and
      // costs nobody their session.
      const renamed = [];
      this.db.transaction(() => {
        for (const { friendly_name } of dupes) {
          const rows = this.db.prepare(
            'SELECT id, last_seen FROM agents WHERE friendly_name = ? AND dead = 0 ORDER BY last_seen DESC'
          ).all(friendly_name);
          // The most-recently-seen keeps the name; everyone else rotates.
          for (let i = 1; i < rows.length; i++) {
            // If a name can't be rotated (reserved label, every suffix exhausted),
            // wipe it rather than kill the agent — the unique index is partial
            // on `friendly_name IS NOT NULL`, so a nameless agent satisfies it
            // and stays alive to be renamed later. This runs during schema init,
            // so it must not be able to throw: a rename failure here would take
            // the whole server down at startup.
            let next = null;
            try {
              next = this.allocateFreshFriendlyName(friendly_name, { excludeId: rows[i].id });
            } catch { next = null; }
            this.db.prepare('UPDATE agents SET friendly_name = ? WHERE id = ?').run(next, rows[i].id);
            renamed.push(`${friendly_name}→${next || '(name cleared)'}`);
          }
        }
      })();
      console.log(`[fleet-store] rotated colliding friendly_names: ${renamed.join(', ')}`);
    }
    // Step 2: create partial unique index (idempotent)
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_live_name
      ON agents(friendly_name) WHERE dead = 0 AND friendly_name IS NOT NULL
    `);

    // ---- FTS tokenizer migration: unicode61 → trigram ----
    // unicode61 treats dashes and colons as token separators, so searching for
    // "chief:day" or "balancing-act" breaks into separate words. trigram preserves
    // them as part of 3-char windows, making dash-named things actually searchable.
    const ftsSchema = this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='events_fts'"
    ).get();
    if (ftsSchema && ftsSchema.sql.includes('unicode61')) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS events_ai;
        DROP TRIGGER IF EXISTS events_ad;
        DROP TRIGGER IF EXISTS events_au;
        DROP TABLE IF EXISTS events_fts;
        CREATE VIRTUAL TABLE events_fts USING fts5(
          text,
          content='events',
          content_rowid='id',
          tokenize='trigram'
        );
        CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
          INSERT INTO events_fts(rowid, text) VALUES (
            new.id,
            CASE
              WHEN new.type = 'activity' THEN trim(
                coalesce(new.text, '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.tool'), '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.description'), '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.input.description'), '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.arg'), '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.input.command'), '')
              )
              ELSE new.text
            END
          );
        END;
        CREATE TRIGGER events_ad AFTER DELETE ON events BEGIN
          INSERT INTO events_fts(events_fts, rowid, text) VALUES(
            'delete',
            old.id,
            CASE
              WHEN old.type = 'activity' THEN trim(
                coalesce(old.text, '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.tool'), '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.description'), '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.input.description'), '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.arg'), '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.input.command'), '')
              )
              ELSE old.text
            END
          );
        END;
        CREATE TRIGGER events_au AFTER UPDATE ON events BEGIN
          INSERT INTO events_fts(events_fts, rowid, text) VALUES(
            'delete',
            old.id,
            CASE
              WHEN old.type = 'activity' THEN trim(
                coalesce(old.text, '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.tool'), '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.description'), '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.input.description'), '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.arg'), '') || ' ' ||
                coalesce(json_extract(old.metadata, '$.input.command'), '')
              )
              ELSE old.text
            END
          );
          INSERT INTO events_fts(rowid, text) VALUES (
            new.id,
            CASE
              WHEN new.type = 'activity' THEN trim(
                coalesce(new.text, '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.tool'), '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.description'), '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.input.description'), '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.arg'), '') || ' ' ||
                coalesce(json_extract(new.metadata, '$.input.command'), '')
              )
              ELSE new.text
            END
          );
        END;
      `);
      this.db.exec("INSERT INTO events_fts(events_fts) VALUES ('rebuild')");
      console.log('[fleet-store] migrated events_fts tokenizer: unicode61 → trigram');
    }

    const sessFtsSchema = this.db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='session_entries_fts'"
    ).get();
    if (sessFtsSchema && sessFtsSchema.sql.includes('unicode61')) {
      this.db.exec(`
        DROP TRIGGER IF EXISTS session_entries_ai;
        DROP TRIGGER IF EXISTS session_entries_ad;
        DROP TABLE IF EXISTS session_entries_fts;
        CREATE VIRTUAL TABLE session_entries_fts USING fts5(
          text,
          content='session_entries',
          content_rowid='id',
          tokenize='trigram'
        );
        CREATE TRIGGER session_entries_ai AFTER INSERT ON session_entries BEGIN
          INSERT INTO session_entries_fts(rowid, text) VALUES (new.id, new.text);
        END;
        CREATE TRIGGER session_entries_ad AFTER DELETE ON session_entries BEGIN
          INSERT INTO session_entries_fts(session_entries_fts, rowid, text) VALUES('delete', old.id, old.text);
        END;
      `);
      this.db.exec("INSERT INTO session_entries_fts(session_entries_fts) VALUES ('rebuild')");
      console.log('[fleet-store] migrated session_entries_fts tokenizer: unicode61 → trigram');
    }

    this.db.exec(`
      DROP TRIGGER IF EXISTS events_ai;
      DROP TRIGGER IF EXISTS events_ad;
      DROP TRIGGER IF EXISTS events_au;
      CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
        INSERT INTO events_fts(rowid, text) VALUES (
          new.id,
          CASE WHEN new.type = 'activity' THEN '' ELSE new.text END
        );
        INSERT INTO activity_events_fts(rowid, text)
        SELECT
          new.id,
          trim(
            coalesce(new.text, '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.tool'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.description'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.input.description'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.arg'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.input.command'), '')
          )
        WHERE new.type = 'activity';
      END;
      CREATE TRIGGER events_ad AFTER DELETE ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, text) VALUES(
          'delete',
          old.id,
          CASE WHEN old.type = 'activity' THEN '' ELSE old.text END
        );
        INSERT INTO activity_events_fts(activity_events_fts, rowid, text)
        SELECT
          'delete',
          old.id,
          trim(
            coalesce(old.text, '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.tool'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.description'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.input.description'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.arg'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.input.command'), '')
          )
        WHERE old.type = 'activity';
      END;
      CREATE TRIGGER events_au AFTER UPDATE OF type, text, metadata ON events BEGIN
        INSERT INTO events_fts(events_fts, rowid, text) VALUES(
          'delete',
          old.id,
          CASE WHEN old.type = 'activity' THEN '' ELSE old.text END
        );
        INSERT INTO activity_events_fts(activity_events_fts, rowid, text)
        SELECT
          'delete',
          old.id,
          trim(
            coalesce(old.text, '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.tool'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.description'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.input.description'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.arg'), '') || ' ' ||
            coalesce(json_extract(old.metadata, '$.input.command'), '')
          )
        WHERE old.type = 'activity';
        INSERT INTO events_fts(rowid, text) VALUES (
          new.id,
          CASE WHEN new.type = 'activity' THEN '' ELSE new.text END
        );
        INSERT INTO activity_events_fts(rowid, text)
        SELECT
          new.id,
          trim(
            coalesce(new.text, '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.tool'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.description'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.input.description'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.arg'), '') || ' ' ||
            coalesce(json_extract(new.metadata, '$.input.command'), '')
          )
        WHERE new.type = 'activity';
      END;
    `);

    // Backfill/migrate split event FTS indexes for existing events. The primary
    // table indexes conversation/task rows; the activity table indexes compact
    // diagnostics, not prettyResult copies of whole tool outputs.
    // Cheap existence check, NOT COUNT(*): FTS5 has no maintained row count, so
    // COUNT(*) scans the whole index — O(events), ~seconds on a large DB, every
    // startup. We only need to know whether the index is EMPTY (one-time backfill).
    const ftsHasRows = this.db.prepare("SELECT 1 FROM events_fts LIMIT 1").get();
    const eventFtsVersion = this.db.prepare("SELECT value FROM search_index_meta WHERE key = 'events_fts_content_version'").get()?.value;
    if (!ftsHasRows || eventFtsVersion !== 'primary-events-plus-activity-diagnostics-v3') {
      this.db.exec(`
        INSERT INTO events_fts(events_fts) VALUES ('delete-all');
        INSERT INTO events_fts(rowid, text)
        SELECT id,
          CASE WHEN type = 'activity' THEN '' ELSE text END
        FROM events;
        INSERT INTO activity_events_fts(activity_events_fts) VALUES ('delete-all');
        INSERT INTO activity_events_fts(rowid, text)
        SELECT id,
          trim(
            coalesce(text, '') || ' ' ||
            coalesce(json_extract(metadata, '$.tool'), '') || ' ' ||
            coalesce(json_extract(metadata, '$.description'), '') || ' ' ||
            coalesce(json_extract(metadata, '$.input.description'), '') || ' ' ||
            coalesce(json_extract(metadata, '$.arg'), '') || ' ' ||
            coalesce(json_extract(metadata, '$.input.command'), '')
          )
        FROM events
        WHERE type = 'activity';
        INSERT OR REPLACE INTO search_index_meta(key, value)
        VALUES ('events_fts_content_version', 'primary-events-plus-activity-diagnostics-v3');
        -- This rebuild just re-indexed every activity event, including the ones
        -- the retention sweep had already dropped, so its watermark is no longer
        -- true. Left standing it would say "pruned through id X" over an index
        -- that holds those rows again, and the sweep would never look below X
        -- again -- a prune that reports nothing to do while the entries are back.
        DELETE FROM search_index_meta WHERE key = 'activity_fts_pruned_through_id';
      `);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS skill_reads (
        agent_id TEXT NOT NULL,
        skill_key TEXT NOT NULL,
        read_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (agent_id, skill_key)
      );
    `);

    // Drill report cards — the graded result of a drill, the "how they performed"
    // half of the education record (skill_reads is the "what they know" half).
    // One row per (agent, drill); a re-run replaces the prior card.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS drill_cards (
        agent_id TEXT NOT NULL,
        drill_id TEXT NOT NULL,
        gradient TEXT,
        pass INTEGER,
        card_json TEXT NOT NULL,
        graded_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (agent_id, drill_id)
      );
    `);

    // ---- Boot-path index migration ----
    // These cover the queries that show up as full SCANs in slowquery logs:
    //   SELECT * FROM agents ORDER BY last_seen DESC          → idx_agents_last_seen
    //   SELECT * FROM agents WHERE dead=0 AND id!=?           → idx_agents_alive
    //   SELECT * FROM agents WHERE friendly_name=?            → (already covered by idx_agents_live_name for dead=0)
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_agents_last_seen ON agents(last_seen DESC);
      CREATE INDEX IF NOT EXISTS idx_agents_alive ON agents(dead, last_seen DESC);
      CREATE INDEX IF NOT EXISTS idx_agents_friendly_name ON agents(friendly_name);
      CREATE INDEX IF NOT EXISTS idx_agents_friendly_name_lower ON agents(lower(friendly_name));
      CREATE INDEX IF NOT EXISTS idx_agents_id_lower ON agents(lower(id));
      CREATE INDEX IF NOT EXISTS idx_recipients_unread ON recipients(event_id) WHERE read = 0;
    `);

    // ---- Name provenance (name-at-time) ----
    // friendly_name rotates (lineage phases, renames, aging out). To render any
    // PAST event with the name the agent ACTUALLY held then, we keep a span log:
    // one row per (agent, name) interval [from_ts, to_ts). to_ts NULL = current;
    // friendly_name NULL = a nameless span (aged-out, reachable only by id).
    // Timestamps are ISO-8601 TEXT — directly comparable to events.timestamp.
    //
    // The two triggers below are the ENFORCEMENT: every friendly_name write —
    // from the rename route, lineage rotation, the worker, or an external sweep
    // script — passes through agents, so no rename can ever skip the history.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS name_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fleet_id TEXT NOT NULL,
        friendly_name TEXT,           -- NULL = nameless span
        from_ts TEXT NOT NULL,        -- ISO-8601, inclusive
        to_ts TEXT                    -- ISO-8601, exclusive; NULL = still current
      );
      CREATE INDEX IF NOT EXISTS idx_name_history_fleet ON name_history(fleet_id, from_ts);
      CREATE INDEX IF NOT EXISTS idx_name_history_open ON name_history(fleet_id) WHERE to_ts IS NULL;
      -- Name resolution reads this table BY NAME, which is the opposite
      -- direction from the two indexes above. It compares lower(friendly_name),
      -- so an index on the bare column cannot serve it and SQLite scans;
      -- the expression index is what makes an exact lookup a seek.
      CREATE INDEX IF NOT EXISTS idx_name_history_name_lower ON name_history(lower(friendly_name));

      -- New agent that registers with a name → open its first span.
      CREATE TRIGGER IF NOT EXISTS name_history_ai AFTER INSERT ON agents
      WHEN NEW.friendly_name IS NOT NULL BEGIN
        INSERT INTO name_history (fleet_id, friendly_name, from_ts, to_ts)
        VALUES (NEW.id, NEW.friendly_name,
                COALESCE(NEW.registered_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')), NULL);
      END;

      -- friendly_name changed (incl. →NULL when aging out, or NULL→ on reanimate):
      -- close the open span, then open a new one iff the new name is non-NULL.
      CREATE TRIGGER IF NOT EXISTS name_history_au AFTER UPDATE OF friendly_name ON agents
      WHEN NEW.friendly_name IS NOT OLD.friendly_name BEGIN
        UPDATE name_history SET to_ts = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE fleet_id = NEW.id AND to_ts IS NULL;
        INSERT INTO name_history (fleet_id, friendly_name, from_ts, to_ts)
          SELECT NEW.id, NEW.friendly_name, strftime('%Y-%m-%dT%H:%M:%fZ','now'), NULL
          WHERE NEW.friendly_name IS NOT NULL;
      END;
    `);

    // Explicit labels are projected from canonical events. The table is only a
    // query cache; every row is rebuildable from events whose metadata contains
    // label_state.labels.
    this.db.exec(`
      DROP TRIGGER IF EXISTS label_history_ai;
      DROP TRIGGER IF EXISTS label_history_au;
      CREATE TABLE IF NOT EXISTS label_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fleet_id TEXT NOT NULL,
        labels TEXT NOT NULL,
        from_ts TEXT NOT NULL,
        to_ts TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_label_history_fleet ON label_history(fleet_id, from_ts);
      CREATE INDEX IF NOT EXISTS idx_label_history_open ON label_history(fleet_id) WHERE to_ts IS NULL;
    `);

    // A label carries one property of its own: whether it is a SINGLETON — a
    // label at most one living agent may hold. Skip, 2026-09-01 03:55 EDT:
    //
    //   labels should be, at creation time, marked singleton or not
    //   like we alreayd have the mechanism for friendlynames
    //   then firendlynames would just be like, effetively singleton labels
    //   but i'm thinking like on-call
    //   perhaps we don't want multiple on-call agents
    //   so if you try to apply on-call
    //   and someone has it, you get an error telling you that like, if you
    //   really mean it, strip it and then apply it
    //
    // This table is NOT a cache over events, and that is deliberate. Which
    // agents hold a label is folded from labeling events; whether the label is
    // singleton is a fact about the token itself, declared once and read back.
    // Rows are never deleted: a label nobody currently holds keeps its
    // definition, so re-applying it later gets the same rule rather than
    // silently becoming an ordinary label because its last holder died.
    //
    // Enforcement is checkNameAvailable, for the reason written there: a label
    // is a string inside the `agents.labels` JSON array rather than a row, so
    // no index can see a second holder the way idx_agents_live_name sees a
    // second holder of a friendly name.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS label_definitions (
        label TEXT PRIMARY KEY,
        singleton INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        created_by TEXT,
        singleton_set_at TEXT,
        singleton_set_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_label_definitions_singleton
        ON label_definitions(label) WHERE singleton = 1;
    `);

    // Skip, 2026-09-01 03:59 EDT: "prob even if like singleton is like an
    // on-creation-time property like; we should like make on-call singleton as
    // a migration or wahtever / obvs". `on-call` predates the property, so it
    // cannot acquire it at creation time; this is that migration.
    //
    // It declares the rule and touches nobody's labels. If several living
    // agents hold `on-call` right now they keep it — nothing here deletes a
    // label — and it is the next application that is rejected. The count is
    // logged rather than repaired, because which of them is on call is not a
    // question this migration can answer.
    // `chief` joined on 2026-09-12 04:10 EDT, on the same reasoning and in the
    // same breath as the documentation of the seat: "we should do the makeing
    // chief and on-call both singleton (non-friendlyname) labels". A seat that
    // two living agents can hold is not a seat.
    const _labelDefNow = new Date().toISOString();
    const _declareSingleton = this.db.prepare(`
      INSERT INTO label_definitions (label, singleton, created_at, created_by, singleton_set_at, singleton_set_by)
      VALUES (?, 1, ?, 'migration', ?, 'migration')
      ON CONFLICT(label) DO UPDATE SET
        singleton = 1,
        singleton_set_at = COALESCE(label_definitions.singleton_set_at, excluded.singleton_set_at),
        singleton_set_by = COALESCE(label_definitions.singleton_set_by, excluded.singleton_set_by)
      WHERE label_definitions.singleton = 0
    `);
    const _countHolders = this.db.prepare(`
      SELECT COUNT(*) AS n FROM agents
      WHERE dead = 0
        AND EXISTS (SELECT 1 FROM json_each(COALESCE(agents.labels, '[]')) WHERE value = ?)
    `);
    for (const _seat of ['on-call', 'chief']) {
      _declareSingleton.run(_seat, _labelDefNow, _labelDefNow);
      const _holders = _countHolders.get(_seat)?.n || 0;
      if (_holders > 1) {
        console.log(`[fleet-store] ${_seat} is now a singleton label; ${_holders} living agents currently hold it. Existing holders are left alone; the next application is what will be rejected.`);
      }
    }

    // Retain the historical table for temporal queries, but remove its row
    // triggers. Insertion does not prove an AI awake or a human here; those are
    // live daemon/browser observations.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runtime_status_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fleet_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('human', 'ai')),
        status TEXT NOT NULL,
        from_ts TEXT NOT NULL,
        to_ts TEXT,
        CHECK (
          (kind = 'human' AND status IN ('here', 'away'))
          OR
          (kind = 'ai' AND status IN ('awake', 'hibernating', 'dead'))
        )
      );
      CREATE INDEX IF NOT EXISTS idx_runtime_status_history_fleet
        ON runtime_status_history(fleet_id, from_ts);
      CREATE INDEX IF NOT EXISTS idx_runtime_status_history_status
        ON runtime_status_history(status, from_ts);
      CREATE INDEX IF NOT EXISTS idx_runtime_status_history_open
        ON runtime_status_history(fleet_id) WHERE to_ts IS NULL;

      DROP TRIGGER IF EXISTS runtime_status_history_ai;
      DROP TRIGGER IF EXISTS runtime_status_history_au;
    `);
  }

  // Match-list length at or below which a windowed text search skips its
  // rowid bounds; see matchListIsShort in _searchAllOnce. Negative: never.
  static SEARCH_SHORT_MATCH_LIST = 5000;

  // Standard SELECT for events — aliases from_id so consumers always see `from`,
  // and gathers the recipient set as a JSON array in `to_json`. There is no
  // scalar recipient column: `to` is a list, produced by hydrateEvent() below,
  // and it has one entry for an ordinary message and N for a group send.
  // Use _EVT for standalone queries, _EVTE for queries that join (prefixes with e.)
  // Built at schema time only on an empty store, and otherwise by the attended
  // `bin/build-session-history-index.mjs <db> --from-type`; see _createTables.
  static FROM_TYPE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_events_from_type_ts
    ON events(from_id, type, timestamp DESC, id DESC)`;

  static _TO_JSON(alias) {
    return `(SELECT json_group_array(agent_id) FROM recipients WHERE event_id = ${alias}.id) as "to_json"`
  }
  get _EVT() { return `id, type, timestamp, from_id as "from", text, metadata, task_id, agent_id, ${FleetStore._TO_JSON('events')}` }
  get _EVTE() { return `e.id, e.type, e.timestamp, e.from_id as "from", e.text, e.metadata, e.task_id, e.agent_id, ${FleetStore._TO_JSON('e')}` }

  // Turn the `to_json` column into the event's recipient list. Every row that
  // leaves this store passes through here, so `recipients` is always an array
  // and there is nowhere left that reads a scalar recipient.
  static hydrateEvent(row) {
    if (!row) return row
    const { to_json, ...event } = row
    let recipients = []
    if (to_json) {
      try { recipients = JSON.parse(to_json).filter(Boolean) } catch { recipients = [] }
    }
    event.recipients = recipients
    return event
  }

  static hydrateEvents(rows) {
    return (rows || []).map(r => FleetStore.hydrateEvent(r))
  }

  _prepareStatements() {
    this._insertEvent = this.db.prepare(`
      INSERT INTO events (type, timestamp, from_id, text, metadata, task_id, agent_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    this._insertRecipient = this.db.prepare(`
      INSERT OR IGNORE INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, ?)
    `);

    // `recipients` is both the recipient set and the durable inbox-delivery
    // state. Read through that projection only: callers cannot use this as a
    // general event-history query, and the bounded join runs inside the store
    // worker.
    // Newest unread first, then reversed by the caller so the page still reads
    // OLDEST FIRST, and this is not a preference. Skip, 2026-08-09:
    // "this is how agents read my messages" / "If they're reading them out of
    // order, they're gonna be fucking confused we won't be able to work
    // together."
    //
    // The mechanism, which is why the obvious improvement is wrong. Reading
    // acks the page, so the next call returns the next unacked page. Order this
    // DESC and a behind agent reads in reverse blocks -- with 12 unread and a
    // page of 4 it sees 9,10,11,12 then 5,6,7,8 then 1,2,3,4. He dictates in
    // bursts, eighteen messages in twenty-five minutes on the night this was
    // written, so that is his argument served backwards. Chronological within a
    // page does not save it; the blocks themselves march backwards.
    //
    // ASC has no such failure at any backlog depth. This was briefly changed to
    // `r.timestamp DESC` for the recency argument below and changed straight
    // back. Do not do it again to `default`.
    //
    // The recency argument is real and belongs in its OWN named view: of 518
    // times an agent left its inbox for history, 509 (98.3%) asked with a
    // `since:` bound. Skip's answer to that was "then have a view that you
    // don't have to read to the end" -- a view, not a change to what every
    // agent gets by default.
    //
    // Ordered on `r.timestamp` rather than the joined `e.timestamp` so it can
    // walk idx_recipients_agent_ts; the two carry the same value, and delivery
    // time is the right key for a delivery queue anyway.
    this._getInboxDeliveriesLimited = this.db.prepare(`
      SELECT ${this._EVTE} FROM recipients r
      JOIN events e ON e.id = r.event_id
      WHERE r.agent_id = ? AND r.read = 0
      ORDER BY r.timestamp ASC
      LIMIT ?
    `);

    this._getInboxDeliveriesRecentLimited = this.db.prepare(`
      SELECT ${this._EVTE} FROM recipients r
      JOIN events e ON e.id = r.event_id
      WHERE r.agent_id = ? AND r.read = 0
      ORDER BY r.timestamp DESC, r.event_id DESC
      LIMIT ?
    `);

    this._getInboxDeliveryCount = this.db.prepare(`
      SELECT COUNT(*) AS c FROM recipients WHERE agent_id = ? AND read = 0
    `);

    // Newest unread, for the page-limited header's "how far behind am I".
    //
    // This number is tied to the page's direction and has been changed twice in
    // one night chasing it, so state the rule rather than the value: the header
    // reports the end an agent CANNOT see. The page is oldest-first, so what it
    // cannot see is the new mail, so this is MAX. If the page order ever
    // changes, this changes with it -- and a header that quietly means its
    // opposite is worse than no header.
    //
    // No join: recipients carries its own timestamp, and
    // idx_recipients_agent_ts(agent_id, timestamp DESC) makes this a seek to
    // the first row rather than a scan of the unread set.
    this._getNewestUnreadAt = this.db.prepare(`
      SELECT MAX(timestamp) AS t FROM recipients WHERE agent_id = ? AND read = 0
    `);

    // Raised and unacknowledged, fleet-wide -- the "oh fuck" view.
    //
    // The borrowed language is alerting, and it answers the three questions
    // this view otherwise has to invent answers to. An alert fires until some
    // responder acknowledges it, so this is NOT scoped to the caller: an alarm
    // someone else already picked up is not an "oh fuck" any more, and one
    // nobody picked up is, whoever it was addressed to. That is the case it
    // exists for -- a bot reported an agent deaf for twelve hours into a room
    // where every inbox was full, so the failure and the silence about it were
    // the same event.
    //
    // Severity is the emitter's, exactly as an alert's is: `priority` is
    // already set by the sender at send time, so nothing here has to judge what
    // counts as bad. Reusing it is what keeps this view from drifting into
    // meaning "recent", which is what a view called `urgent` would have done.
    //
    // Delivered means it has recipients at all; unacknowledged means no
    // recipient row is read. Bounded by a time window and a row cap because
    // this is a fleet-wide scan -- idx_events_ts makes the window a seek.
    //
    // Keep this a PULL against the store. Do not rebuild it on top of a
    // notification, and do not "improve" it by having something push alerts
    // to a view. Most health checking here rides the same transport it is
    // checking, so it goes quiet in exactly the conditions worth hearing
    // about: the dev bot suppressed 1,087 failure notices between 2026-07-25
    // and 2026-08-08 without sending any of them, 753 for `ws not connected`.
    // A reader that asks the database a question survives that; a reader
    // waiting to be told does not. That independence is most of what this view
    // is worth, and it is the property to preserve if it is ever reworked.
    this._getUnreadRaisedFleetWide = this.db.prepare(`
      SELECT ${this._EVTE} FROM events e
      WHERE e.timestamp >= ?
        AND json_extract(e.metadata, '$.priority') IN ('urgent', 'important')
        AND EXISTS (SELECT 1 FROM recipients r WHERE r.event_id = e.id)
        AND NOT EXISTS (SELECT 1 FROM recipients r2 WHERE r2.event_id = e.id AND r2.read = 1)
      ORDER BY e.timestamp DESC
      LIMIT ?
    `);

    // Incrementally bump last_active for the event's sender only: receiving an
    // event is not the agent doing anything, and bumping recipients made idle
    // agents climb the recency sort whenever someone messaged them.
    // The first two params are the event timestamp; MAX keeps the newest if
    // events arrive out of order. The third is a JSON array of agent ids.
    this._updateAgentLastActive = this.db.prepare(`
      UPDATE agents SET last_active = MAX(COALESCE(last_active, ?), ?)
      WHERE id IN (SELECT value FROM json_each(?))
    `);

    this._markRead = this.db.prepare(`
      UPDATE recipients SET read = 1 WHERE agent_id = ? AND read = 0
    `);

    this._markEventRead = this.db.prepare(`
      UPDATE recipients SET read = 1 WHERE event_id = ? AND agent_id = ?
    `);

    this._updateEventMetadata = this.db.prepare(`
      UPDATE events SET metadata = json_patch(COALESCE(metadata, '{}'), json_remove(?, '$.reviewedAction')) WHERE id = ?
    `);

    // Distinct from _updateEventMetadata above, which MERGES via json_patch.
    // This one REPLACES. Callers that derive a complete metadata object and
    // want a removed key to stay removed need replacement — json_patch would
    // keep the old key, and additionally reads a null value as "delete this
    // key", so the two are not interchangeable in either direction.
    // Restore the protected subtree from the row at UPDATE time. A recipient
    // delivering an older complete metadata snapshot cannot undo a decision.
    const replacement = `CASE WHEN json_type(metadata, '$.reviewedAction') = 'object'
      THEN json_set(json_remove(@metadata, '$.reviewedAction'), '$.reviewedAction', json_extract(metadata, '$.reviewedAction'))
      ELSE json_remove(@metadata, '$.reviewedAction') END`;
    this._replaceEventMetadata = this.db.prepare(`
      UPDATE events SET metadata = ${replacement} WHERE id = @id
    `);

    this._replaceEventTextAndMetadata = this.db.prepare(`
      UPDATE events SET text = CASE WHEN json_type(metadata, '$.reviewedAction') IS NULL THEN @text ELSE text END,
        metadata = ${replacement} WHERE id = @id
    `);

    this._unreadPendingRow = this.db.prepare(`
      SELECT read FROM recipients WHERE event_id = ? AND agent_id = ?
    `);

    // Claude Code can write the same user message to its JSONL more than once
    // (compaction, in particular), and several daemons compound that. The
    // daemon dedups within its own offset; this is the authoritative check.
    this._terminalChatDuplicate = this.db.prepare(`
      SELECT 1 FROM events e
      JOIN recipients r ON r.event_id = e.id
      WHERE e.timestamp = ? AND e.from_id = ? AND r.agent_id = ? AND substr(e.text, 1, 500) = ? AND e.type = 'chat'
      LIMIT 1
    `);

    // The muse history backfill re-sends every identified session on every
    // daemon boot, and the live tail sends the same records as they land. Both
    // stamp the same operation identity; this is the authoritative check that
    // keeps the second copy out. Served by idx_events_activity_operation_id
    // (idx_events_operation_id is partial to report/chat/task_done and cannot
    // serve activity rows — without this index the check is a full scan).
    this._activityOperationDuplicate = this.db.prepare(`
      SELECT 1 FROM events
      WHERE type = 'activity' AND json_extract(metadata, '$.client_operation_id') = ?
      LIMIT 1
    `);

    // Agent queries
    this._upsertAgent = this.db.prepare(`
      INSERT INTO agents (id, parent_agent_id, friendly_name, pretty_name, labels, registered_at, last_seen, dead, human, is_manager, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        parent_agent_id = COALESCE(excluded.parent_agent_id, agents.parent_agent_id),
        friendly_name = COALESCE(excluded.friendly_name, agents.friendly_name),
        pretty_name = COALESCE(excluded.pretty_name, agents.pretty_name),
        labels = COALESCE(excluded.labels, agents.labels),
        registered_at = COALESCE(excluded.registered_at, agents.registered_at),
        last_seen = excluded.last_seen,
        dead = excluded.dead,
        human = excluded.human,
        is_manager = excluded.is_manager,
        metadata = CASE
          WHEN excluded.metadata IS NULL THEN agents.metadata
          WHEN agents.metadata IS NULL THEN excluded.metadata
          ELSE json_patch(agents.metadata, excluded.metadata)
        END
    `);
    const AGENT_SELECT = [
      'agents.*',
      'lineages.friendly_name AS lineage_name',
      'route.agent_id IS NOT NULL AS route_present',
      'route.daemon_key AS route_daemon_key',
      // The usage-limit refusal is the one sender event that does not advance
      // last_active (isActualFleetActivity), so a refusal newer than
      // last_active is the agent's newest word: it is limited until it acts
      // again. Only the events after last_active are read.
      `CASE WHEN agents.dead = 0 AND agents.human = 0 THEN (
        SELECT json_object('at', e.timestamp, 'text', e.text) FROM events e INDEXED BY idx_events_from
        WHERE e.from_id = agents.id AND e.timestamp > COALESCE(agents.last_active, '')
          AND e.type = 'activity' AND json_extract(e.metadata, '$.tool') = '_text'
          AND e.text LIKE '%hit your%limit%'
        ORDER BY e.timestamp DESC LIMIT 1
      ) END AS usage_limit_json`,
    ].join(', ');
    const AGENT_JOIN = `FROM agents
      LEFT JOIN lineages ON lineages.id = agents.lineage_id
      LEFT JOIN agent_daemon_routes route ON route.agent_id = agents.id`;
    // Kept on the instance so a batched read can select the SAME row shape as a
    // single one. getAgentsByIds used to build its own narrower query, which is
    // survivable while it only feeds callers that want a name — and silently
    // wrong the moment it stands in for getAgent, because the two runtime
    // subqueries below are what keep an agent from reading as HIBERNATING.
    this._AGENT_SELECT = AGENT_SELECT;
    this._AGENT_JOIN = AGENT_JOIN;
    this._getAgent = this.db.prepare(`SELECT ${AGENT_SELECT} ${AGENT_JOIN} WHERE agents.id = ?`);
    // A daemon's agents are the ones it most recently reported as its own.
    this._getAgentsByCloudSession = this.db.prepare(`SELECT ${AGENT_SELECT} ${AGENT_JOIN} WHERE json_extract(agents.metadata, '$.cloud_session_id') = @session`);
    this._getAgentsByDaemonKey = this.db.prepare(`SELECT ${AGENT_SELECT} ${AGENT_JOIN} WHERE agents.dead = 0 AND agents.id IN (SELECT agent_id FROM agent_daemon_routes WHERE daemon_key = @daemonKey)`);
    // No ORDER BY: among several dead rows sharing one friendly_name (death frees
    // the name, so repeats accumulate) `.get()` returns whichever row the query
    // plan visits first. Live names are unique, so this only bites all-dead
    // names — and there the choice is genuinely arbitrary. Do not build
    // most-recent or any other certainty on it; add an ORDER BY first.
    this._getAgentByName = this.db.prepare(`SELECT ${AGENT_SELECT} ${AGENT_JOIN} WHERE agents.friendly_name = ?`);
    this._getLiveAgentsByFriendlyName = this.db.prepare(`SELECT ${AGENT_SELECT} ${AGENT_JOIN} WHERE agents.dead = 0 AND agents.friendly_name = ?`);
    this._getLiveHumanByFriendlyName = this.db.prepare('SELECT * FROM agents WHERE friendly_name = ? AND dead = 0 AND human = 1');
    this._nameTakenByOther = this.db.prepare('SELECT id FROM agents WHERE friendly_name = ? AND dead = 0 AND id != ?');
    // findAgent's name branch. Deliberately the bare row, not AGENT_SELECT: the
    // branch this replaced also read `SELECT *`, so keeping it identical makes
    // removing the tie-break a pure deletion. (It means a name lookup returns no
    // lineage_name while an id lookup does — a real inconsistency, but an
    // existing one, and not this change's to alter.)
    this._getLiveAgentRowByFriendlyName = this.db.prepare('SELECT * FROM agents WHERE friendly_name = ? AND dead = 0');
    this._getAgentDaemonRoute = this.db.prepare('SELECT agent_id, daemon_key FROM agent_daemon_routes WHERE agent_id = ?');
    // When an agent most recently ENTERED a runtime status. Walks
    // idx_runtime_status_history_fleet (fleet_id, from_ts).
    //
    // Not `to_ts IS NULL`: by the time a returning agent asks how long it was
    // away, its hibernating span may already have been closed by the awake
    // transition. The most recent span of that status is the right one open or
    // shut.
    this._lastRuntimeStatusSince = this.db.prepare(`
      SELECT from_ts FROM runtime_status_history
      WHERE fleet_id = ? AND status = ?
      ORDER BY from_ts DESC, id DESC
      LIMIT 1
    `);
    this._setAgentDaemonRoute = this.db.prepare(`
      INSERT INTO agent_daemon_routes (agent_id, daemon_key) VALUES (?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET daemon_key = excluded.daemon_key
    `);
    // last_active is a maintained column on agents (bumped on every event
    // insert — see share()), so this is a plain indexed read that never touches
    // the events table. Earlier versions computed last_active inline (correlated
    // subquery, then a grouped index pass); both scanned ~400k events per call
    // and pinned the event loop for seconds-to-tens-of-seconds under load.
    this._getAllAgents = this.db.prepare(`SELECT ${AGENT_SELECT} ${AGENT_JOIN} ORDER BY agents.last_seen DESC`);
    // Live-only roster (the agents panel never shows dead agents). Indexed by
    // idx_agents_alive(dead, last_seen DESC) → returns ~tens of rows, not ~1300.
    this._getAliveAgents = this.db.prepare(`SELECT ${AGENT_SELECT} ${AGENT_JOIN} WHERE agents.dead = 0 AND COALESCE(json_extract(agents.metadata, '$.shell'), 0) != 1 ORDER BY agents.last_seen DESC`);
    // The complement: alive rows still carrying the mint's shell flag. A mint writes
    // metadata.shell=1 before the daemon launches, and login is the only thing that
    // clears it — so a launch that never reaches login leaves a real, fully populated
    // row that no roster read returns. Selected separately rather than by widening the
    // query above, which the agents panel and the descendant walks also use.
    this._getPendingShellAgents = this.db.prepare(`SELECT ${AGENT_SELECT} ${AGENT_JOIN} WHERE agents.dead = 0 AND COALESCE(json_extract(agents.metadata, '$.shell'), 0) = 1 ORDER BY agents.last_seen DESC`);
    // Dead discovery (tail-11): the dead table for roster routes whose filter
    // can match a dead row. Read only on that path — the live roster never
    // pays for it. Indexed the same way as the alive read.
    this._getDeadAgents = this.db.prepare(`SELECT ${AGENT_SELECT} ${AGENT_JOIN} WHERE agents.dead = 1 ORDER BY agents.last_seen DESC`);
    // id→friendly_name only — for labeling chat history without hydrating all
    // ~1300 agents (parsing labels/metadata/session JSON per row).
    this._getAgentNames = this.db.prepare(`SELECT id, friendly_name FROM agents`);
    this._getAgentDisplayNames = this.db.prepare(`
      SELECT agents.id, agents.pretty_name, agents.friendly_name,
             lineages.friendly_name AS lineage_name
      FROM agents
      LEFT JOIN lineages ON lineages.id = agents.lineage_id
    `);
    this._updateAgentLastSeen = this.db.prepare('UPDATE agents SET last_seen = ? WHERE id = ?');
    this._markAgentDead = this.db.prepare('UPDATE agents SET dead = 1 WHERE id = ?');
    this._retirePendingShell = this.db.prepare(`
      UPDATE agents
      SET dead = 1
      WHERE id = ?
        AND dead = 0
        AND COALESCE(json_extract(metadata, '$.shell'), 0) = 1
    `);
    this._markAgentAlive = this.db.prepare('UPDATE agents SET dead = 0 WHERE id = ?');

    // Task queries
    this._upsertTask = this.db.prepare(`
      INSERT INTO tasks (id, agent, description, message, delegated_by, delegated_at, status, acknowledged, completed_at, last_checked, updated_at, blocked_by, success_criteria, reported, synthetic, metadata)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent = excluded.agent,
        description = excluded.description,
        message = COALESCE(excluded.message, tasks.message),
        delegated_by = COALESCE(excluded.delegated_by, tasks.delegated_by),
        status = excluded.status,
        acknowledged = excluded.acknowledged,
        completed_at = excluded.completed_at,
        last_checked = excluded.last_checked,
        updated_at = excluded.updated_at,
        blocked_by = excluded.blocked_by,
        success_criteria = COALESCE(excluded.success_criteria, tasks.success_criteria),
        reported = excluded.reported,
        synthetic = excluded.synthetic,
        metadata = COALESCE(excluded.metadata, tasks.metadata)
    `);

    this._getTask = this.db.prepare('SELECT * FROM tasks WHERE id = ?');
    this._getActiveTasksByAgent = this.db.prepare("SELECT * FROM tasks WHERE agent = ? AND status NOT IN ('done', 'retracted') ORDER BY delegated_at DESC");
    this._getActiveTasksByAgentLimited = this.db.prepare("SELECT * FROM tasks WHERE agent = ? AND status NOT IN ('done', 'retracted') ORDER BY delegated_at DESC LIMIT ?");
    this._getActiveTaskCountByAgent = this.db.prepare("SELECT COUNT(*) as c FROM tasks WHERE agent = ? AND status NOT IN ('done', 'retracted')");
    this._getAllActiveTasks = this.db.prepare("SELECT * FROM tasks WHERE status NOT IN ('done', 'retracted') ORDER BY delegated_at DESC");
    this._getActiveTaskCount = this.db.prepare("SELECT COUNT(*) as c FROM tasks WHERE status NOT IN ('done', 'retracted')");
    this._getActiveTasksPage = this.db.prepare(`
      SELECT * FROM tasks
      WHERE status NOT IN ('done', 'retracted')
        AND (delegated_at < @delegatedAt OR (delegated_at = @delegatedAt AND id < @id))
      ORDER BY delegated_at DESC, id DESC
      LIMIT @limit
    `);
    this._getAllTasks = this.db.prepare('SELECT * FROM tasks ORDER BY delegated_at DESC');
    this._hasSessionEntries = this.db.prepare('SELECT 1 FROM session_entries WHERE session_id = ? LIMIT 1');
    this._getDelegateEventForTask = this.db.prepare(`
      SELECT ${this._EVT} FROM events WHERE task_id = ? AND type = 'delegate' ORDER BY id DESC LIMIT 1
    `);
    this._getEventsForTask = this.db.prepare(`
      SELECT ${this._EVT} FROM events WHERE task_id = ? ORDER BY id ASC LIMIT ?
    `);
    // Who edited which file of a project, and when. The edit bridge's
    // provenance join: a build records no author anywhere -- the shadow commit
    // says `Build at <time>` and the daemon's revision commit says `tlda
    // project revision` -- so the only record of who made an edit is the
    // activity event the daemon already stamps with the project and the
    // project-relative file (bin/fleet-daemon.mjs, sourceFileForAbsolutePath).
    //
    // The whole predicate is SQL, including the two metadata reads, so the
    // window and the project both bound the scan rather than being applied to
    // a page that has already been cut.
    this._listSourceEditActivity = this.db.prepare(`
      SELECT ${this._EVT} FROM events
      WHERE type = 'activity'
        AND timestamp > ? AND timestamp <= ?
        AND json_extract(metadata, '$.project') = ?
        AND json_extract(metadata, '$.sourceFile') IS NOT NULL
      ORDER BY timestamp ASC LIMIT ?
    `);
    this._getUnreadForEvent = this.db.prepare('SELECT event_id, agent_id, read FROM recipients WHERE event_id = ? AND agent_id = ?');
    // Retract/retire clears the obligation by marking it read. It must not
    // delete the row: the row is the record that the message was addressed to
    // that agent, and that fact survives the task being withdrawn.
    this._clearUnreadForEvent = this.db.prepare('UPDATE recipients SET read = 1 WHERE event_id = ? AND agent_id = ? AND read = 0');

    // Shared doc queries
    // A null path/title/agent CLEARS the stored value; it does not preserve it.
    // This statement used to COALESCE those three, but nothing called the
    // method — the two live share paths (the shared-docs-set socket verb and
    // POST /api/shared-docs) each ran their own copy of this SQL with plain
    // `= excluded.x`, so clearing is the behaviour the app actually has. The
    // method now matches the app rather than the app matching the method.
    // shared_at is left alone on conflict: the first share is when it was
    // shared.
    this._upsertSharedDoc = this.db.prepare(`
      INSERT INTO shared_docs (doc, path, title, agent, ephemeral, shared_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(doc) DO UPDATE SET
        path = excluded.path,
        title = excluded.title,
        agent = excluded.agent,
        ephemeral = excluded.ephemeral,
        updated_at = excluded.updated_at
    `);

    this._getSharedDoc = this.db.prepare('SELECT * FROM shared_docs WHERE doc = ?');
    this._getAllSharedDocs = this.db.prepare('SELECT * FROM shared_docs ORDER BY updated_at DESC');

    // Wiretap queries
    this._addWiretap = this.db.prepare('INSERT INTO wiretaps (agent_id, filter, types) VALUES (?, ?, ?)');
    this._getWiretaps = this.db.prepare('SELECT * FROM wiretaps WHERE ended_at IS NULL');
    this._getResolvableWiretaps = this.db.prepare(`
      SELECT * FROM wiretaps
      WHERE ended_at IS NULL
        AND json_type(CASE WHEN json_valid(filter) THEN filter ELSE 'null' END) = 'text'
        AND json_extract(filter, '$') != 'to:' || agent_id
        -- The suppression list is live subscriptions only. Without the
        -- ended_at test an ended subscription would go on suppressing the
        -- wiretap it once adapted, which is a silent loss of delivery that
        -- nothing surfaces.
        AND id NOT IN (
          SELECT adapter_id FROM subscriptions
          WHERE adapter = 'wiretap' AND adapter_id IS NOT NULL AND ended_at IS NULL
        )
    `);
    // A subscription is read from the subscriptions table. `query` is the filter;
    // there is no second row holding a copy of it under an older name.
    this._getResolvableSubscriptionWiretaps = this.db.prepare(`
      SELECT
        s.subscription_id,
        s.owner,
        s.query,
        s.notification_policy,
        s.created_at AS subscription_created_at,
        s.created_by,
        s.adapter,
        s.adapter_id,
        s.subscription_id AS id,
        s.owner AS agent_id,
        json_quote(s.query) AS filter,
        NULL AS types,
        s.created_at
      FROM subscriptions s
      JOIN agents a ON a.id = s.owner AND a.dead = 0
      WHERE s.ended_at IS NULL
    `);
    this._getWiretapsByAgent = this.db.prepare('SELECT * FROM wiretaps WHERE agent_id = ? AND ended_at IS NULL');
    this._endWiretap = this.db.prepare('UPDATE wiretaps SET ended_at = ? WHERE id = ? AND ended_at IS NULL');
    this._endWiretapsByAgent = this.db.prepare('UPDATE wiretaps SET ended_at = ? WHERE agent_id = ? AND ended_at IS NULL');
    this._addSubscription = this.db.prepare(`INSERT INTO subscriptions (owner, query, notification_policy, created_at, created_by, adapter, adapter_id, mandatory) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    this._getSubscriptionsByOwner = this.db.prepare('SELECT * FROM subscriptions WHERE owner = ? AND ended_at IS NULL ORDER BY subscription_id DESC');
    this._getSubscriptionsByAdapter = this.db.prepare('SELECT * FROM subscriptions WHERE adapter = ? AND ended_at IS NULL ORDER BY subscription_id');
    this._getSubscription = this.db.prepare('SELECT * FROM subscriptions WHERE subscription_id = ? AND ended_at IS NULL');
    this._endSubscription = this.db.prepare('UPDATE subscriptions SET ended_at = ? WHERE subscription_id = ? AND ended_at IS NULL');
    this._endSubscriptionsByOwner = this.db.prepare('UPDATE subscriptions SET ended_at = ? WHERE owner = ? AND ended_at IS NULL');
    this._updateWiretapFilter = this.db.prepare('UPDATE wiretaps SET filter = ? WHERE id = ?');

    // Event queries for chat history
    const E = this._EVT;
    const chatTypePh = CHAT_HISTORY_EVENT_TYPES.map(() => '?').join(',');
    // Selection is always DESC — the newest rows are the page — and the final
    // order is applied by an outer sort so callers never reverse an array.
    this._queryEventsBefore = this.db.prepare(`
      SELECT * FROM (SELECT ${E} FROM events INDEXED BY idx_events_ts WHERE timestamp < ? AND type IN (${chatTypePh}) ORDER BY timestamp DESC LIMIT ?) ORDER BY timestamp ASC
    `);
    this._queryEventsBeforeDesc = this.db.prepare(`
      SELECT ${E} FROM events INDEXED BY idx_events_ts WHERE timestamp < ? AND type IN (${chatTypePh}) ORDER BY timestamp DESC LIMIT ?
    `);
    this._queryEventsLatest = this.db.prepare(`
      SELECT * FROM (SELECT ${E} FROM events INDEXED BY idx_events_ts WHERE type IN (${chatTypePh}) ORDER BY timestamp DESC LIMIT ?) ORDER BY timestamp ASC
    `);
    this._queryEventsLatestDesc = this.db.prepare(`
      SELECT ${E} FROM events INDEXED BY idx_events_ts WHERE type IN (${chatTypePh}) ORDER BY timestamp DESC LIMIT ?
    `);
    // Agent-scoped history matches the exact requested fleet ids. The SQL has
    // variable arity and is built per-call in queryChatHistory().
    this._queryEventsByType = this.db.prepare(`
      SELECT ${E} FROM events WHERE type = ? ORDER BY timestamp DESC LIMIT ?
    `);
    // QA system queries
    this._setQaConfig = this.db.prepare('INSERT OR REPLACE INTO qa_config (key, value) VALUES (?, ?)');
    this._getQaConfig = this.db.prepare('SELECT value FROM qa_config WHERE key = ?');
    this._getAllQaConfig = this.db.prepare('SELECT * FROM qa_config');
    this._insertQaReport = this.db.prepare(`
      INSERT INTO qa_reports (task_id, agent_id, task_type, fields, submitted_at, superseded)
      VALUES (?, ?, ?, ?, ?, 0)
    `);
    this._supersedeQaReports = this.db.prepare('UPDATE qa_reports SET superseded = 1 WHERE task_id = ? AND superseded = 0');
    this._getActiveQaReport = this.db.prepare('SELECT * FROM qa_reports WHERE task_id = ? AND superseded = 0 ORDER BY id DESC LIMIT 1');
    this._insertQaSignature = this.db.prepare(`
      INSERT INTO qa_signatures (task_id, report_id, agent_id, verdict, notes, signed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    this._getQaSignatures = this.db.prepare('SELECT * FROM qa_signatures WHERE report_id = ? ORDER BY signed_at ASC');
    this._getQaSignaturesByTask = this.db.prepare('SELECT * FROM qa_signatures WHERE task_id = ? ORDER BY signed_at DESC');
  }

  // Run a prepared statement and parse metadata JSON on each row
  _query(stmt, ...args) {
    return stmt.all(...args).map(r => ({
      ...r,
      metadata: r.metadata ? JSON.parse(r.metadata) : null,
    }))
  }

  _filterAgentsCurrent(ids) {
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (!unique.length) return [];
    const out = [];
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const holes = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(`
        SELECT id, friendly_name, labels, human, dead
        FROM agents WHERE id IN (${holes})
      `).all(...chunk);
      for (const row of rows) {
        let labels = [];
        try { labels = row.labels ? JSON.parse(row.labels) : []; } catch (e) {
          // Preserve event delivery; the corrupt participant is addressable by id.
          console.warn(`[fleet-store] corrupt labels JSON for filter participant ${row.id}: ${e.message}`);
        }
        out.push({ ...row, labels, human: !!row.human, dead: !!row.dead });
      }
    }
    return out;
  }

  // ---- share() — the single write primitive ----

  /**
   * Write an event to the store. This is the ONE function that writes data.
   *
   * @param {Object} event
   * @param {string} event.type - Event type (chat, delegate, task_done, task_update, report, register, lifecycle)
   * @param {string} [event.from] - Sender agent ID
   * @param {string[]|string} [event.to] - Recipient agent IDs. A bare string is
   *   the one-recipient case of the same list; there is no primary recipient.
   * @param {string} [event.text] - Message text or description
   * @param {Object} [event.metadata] - Type-specific data (JSON-serialized)
   * @param {string} [event.taskId] - Associated task ID
   * @param {string} [event.agentId] - Subject agent ID
   * @param {boolean} [event.unread] - If true, the recipients start unread
   * @returns {Object} The inserted event with its ID
   */
  _writeEventRecord(event, typedReview = false) {
    const ts = event.timestamp || new Date().toISOString();
    let metadata = event.metadata || null;
    // One send is one event with a recipient list. A scalar `to` is accepted as
    // the one-element case so non-message writers (lifecycle, activity, timer)
    // read naturally; it is not a primary recipient.
    const addressed = [...new Set((Array.isArray(event.to) ? event.to : [event.to]).filter(Boolean))];

    // Who it was addressed to. Kept as its own field because the recipient rows
    // are what an inbox reads and are not, on their own, a record of the address.
    if (addressed.length) {
      if (typeof metadata === 'string') {
        try { metadata = JSON.parse(metadata) } catch { metadata = {} }
      }
      if (!metadata || typeof metadata !== 'object') metadata = {};
      metadata = { ...metadata, addressed_to: [...addressed] };
    }
    if (!typedReview && metadata && Object.hasOwn(metadata, 'reviewedAction')) {
      throw new Error('Use the typed operation review');
    }
    const meta = metadata ? JSON.stringify(metadata) : null;

    // The events INSERT runs inside fleet-store.worker.mjs: a slow FTS merge
    // here never freezes the main event loop. This synchronous write can join a
    // caller's transaction when the event accompanies a task transition.
    const result = this._wAwait(this._insertEvent, [
      event.type,
      ts,
      event.from || null,
      event.text || null,
      meta,
      event.taskId || null,
      event.agentId || null,
    ]);

    const eventId = result.lastInsertRowid;

    // Only the direct addressees are unread-by-default in the message case.
    // Channel notifications are only previews.
    //
    // `amend` is in this set because an amend is the message its recipients are
    // now reading. Excluded here, an amend could never be unread for anyone, so
    // it never appeared in an inbox and nothing could notify on it — an agent
    // that answered Skip by amending its own earlier message left his screen
    // unchanged and his inbox empty while it sat there having answered. Callers
    // that amend for a reason other than a new body — attachment
    // materialization, which re-emits the same text — pass `unread: false` and
    // stay silent.
    const startsUnread = event.unread !== false && (event.type === 'chat' || event.type === 'delegate' || event.type === 'amend');
    const recipientRows = new Map();
    for (const id of addressed) recipientRows.set(id, startsUnread ? 0 : 1);
    // Written before returning so callers that immediately retract can operate
    // on a real row.
    for (const [id, read] of recipientRows) {
      this._wAwait(this._insertRecipient, [eventId, id, ts, read]);
    }

    const recipients = [...addressed];

    // Maintain agents.last_active incrementally, ordered after the insert, so
    // getAllAgents never scans events. Only the sender acted; recipients and
    // events with no sender (lifecycle, task_update) bump nobody. A login is
    // the agent's MCP reconnecting (every daemon restart re-logs everyone in)
    // and a synthetic event (spawn of an existing agent) is recorded on the
    // agent's behalf; neither is the agent doing anything.
    if (event.from && isActualFleetActivity(event.type, metadata, event.text)) {
      this._wAwait(this._updateAgentLastActive, [ts, ts, JSON.stringify([event.from])]);
    }

    const inserted = {
      id: Number(eventId),
      type: event.type,
      timestamp: ts,
      from_id: event.from || null,
      recipients,
      text: event.text || null,
      metadata,
      task_id: event.taskId || null,
      agent_id: event.agentId || null,
      read: false,
    };

    return inserted;
  }

  async _insertEventRecord(event, { notify = true } = {}, typedReview = false) {
    const inserted = this._writeEventRecord(event, typedReview);
    if (notify) this._notifyEvent(inserted);
    return inserted;
  }

  // The original chat and its delegations commit together. A closing report
  // likewise commits its chat, answer and task history before delivery starts.
  insertChoiceChat(event, { sections, completion }) {
    const tasks = [];
    const events = [];
    const write = record => this._writeEventRecord({ timestamp: event.timestamp, ...record });
    const result = this.db.transaction(() => {
      if (completion) {
        const task = this.getTask(completion.taskId);
        const choice = task?.metadata?.choice;
        const answer = choiceTaskAnswer(task, event.from, completion.input);
        if (choice.answer) return { replay: true, answer, id: choice.chatEventId };
        if (event.to.length !== 1 || event.to[0] !== task.delegated_by) throw new Error('Choice report recipient changed');
        const metadata = { trace_id: event.metadata.trace_id, client_operation_id: event.metadata.client_operation_id };
        const report = write({ type: 'report', from: event.from, agentId: event.from, taskId: task.id,
          text: answer.text, metadata: { ...metadata, close_requested: true } });
        const closing = { close_reason: 'done', closed_by: event.from };
        const done = write({ type: 'task_done', from: event.from, agentId: event.from, taskId: task.id,
          text: task.description, metadata: { ...metadata, ...closing, report_event_id: report.id } });
        const chat = write({ ...event, metadata: { ...event.metadata, report_event_id: report.id } });
        const completed = { ...task, status: 'done', completed_at: event.timestamp,
          metadata: { ...task.metadata, ...closing, choice: { ...choice, answer, chatEventId: chat.id } } };
        this._writeTask(completed);
        tasks.push(completed);
        events.push(report, done);
        return { ...chat, answer };
      }

      const [agent] = event.to;
      if (!event.from || event.to.length !== 1 || !this.getAgent(agent)?.human)
        throw new Error('A choice section requires one human recipient');
      const chat = write(event);
      let lastIndex = 0;
      for (const { title, sectionIndex, options } of sections) {
        if (typeof title !== 'string' || !title.trim() || !Number.isSafeInteger(sectionIndex) || sectionIndex <= lastIndex ||
            !Array.isArray(options) || !options.length || !options.every(o => typeof o?.label === 'string' && o.label.trim() &&
              typeof o.command === 'string' && o.command.trim() && (o.text == null || typeof o.text === 'string')))
          throw new Error('Invalid choice section or options');
        lastIndex = sectionIndex;
        const choice = { messageId: chat.id, sectionIndex, options };
        const task = { id: `choice:${chat.id}:${sectionIndex}`, agent, description: title, message: title,
          delegated_by: event.from, delegated_at: event.timestamp, status: 'pending', metadata: { choice } };
        this._writeTask(task);
        tasks.push(task);
        events.push(write({ type: 'delegate', from: event.from, to: agent, taskId: task.id,
          text: title, metadata: { message: title, criteria: [], choice } }));
      }
      return chat;
    })();
    for (const task of tasks) {
      this._queueTaskDocChange({ type: 'update', task, actor: event.from });
      this._queueTaskDelta({ type: 'upsert', task: this.getTask(task.id) });
    }
    for (const history of events) this._notifyEvent(history);
    return result;
  }

  insertEventRecord(event, options = {}) {
    return this._insertEventRecord(event, options);
  }

  // Deleting a row from an external-content FTS5 table requires handing back the
  // text that was indexed, EXACTLY. A mismatch does not error — it corrupts the
  // index. So this is the live `events_ai` trigger's expression, verbatim, read
  // off sqlite_master on the deployed database rather than copied from a source
  // file (three definitions of that trigger exist in this file, and only the one
  // the database actually holds is authoritative).
  static _ACTIVITY_FTS_TEXT(alias) {
    return `trim(
      coalesce(${alias}.text, '') || ' ' ||
      coalesce(json_extract(${alias}.metadata, '$.tool'), '') || ' ' ||
      coalesce(json_extract(${alias}.metadata, '$.description'), '') || ' ' ||
      coalesce(json_extract(${alias}.metadata, '$.input.description'), '') || ' ' ||
      coalesce(json_extract(${alias}.metadata, '$.arg'), '') || ' ' ||
      coalesce(json_extract(${alias}.metadata, '$.input.command'), '')
    )`
  }

  /**
   * Drop `activity_events_fts` entries for activity events past the retention
   * horizon. The events themselves are untouched and stay readable in history;
   * only full-text search over old tool calls goes.
   *
   * Progress is a monotonic id watermark in `search_index_meta`, and that is a
   * correctness device, not bookkeeping: FTS5 has no "delete if present", so
   * deleting the same rowid twice corrupts the index. Only ids strictly above
   * the mark are ever touched, so a crash or an overlapping run repeats nothing.
   *
   * The mark advances to the last id in the batch, which can step over a row
   * whose id is in range but whose timestamp is not yet past the cutoff — that
   * row then keeps its index entry for good. That is the safe direction to be
   * wrong in: the failure is a few stale entries, never a double delete.
   */
  pruneActivityEventsFts({
    now = new Date(),
    retentionDays = ACTIVITY_FTS_RETENTION_DAYS,
    batchMax = ACTIVITY_FTS_PRUNE_BATCH_MAX,
  } = {}) {
    const limit = Math.floor(Number(batchMax) || 0)
    if (limit <= 0 || !(Number(retentionDays) > 0)) return { deleted: 0, through: null }
    const cutoff = new Date(now.getTime() - Number(retentionDays) * 24 * 60 * 60 * 1000).toISOString()
    return this.db.transaction(() => {
      const mark = Number(this.db.prepare(
        "SELECT value FROM search_index_meta WHERE key = 'activity_fts_pruned_through_id'"
      ).get()?.value) || 0
      // (type, id) is idx_events_type_id, so this is an index walk from the mark.
      const rows = this.db.prepare(`
        SELECT id FROM events
         WHERE type = 'activity' AND id > ? AND timestamp < ?
         ORDER BY id ASC LIMIT ?
      `).all(mark, cutoff, limit)
      if (!rows.length) return { deleted: 0, through: mark }
      const through = rows[rows.length - 1].id
      const deleted = this.db.prepare(`
        INSERT INTO activity_events_fts(activity_events_fts, rowid, text)
        SELECT 'delete', e.id, ${FleetStore._ACTIVITY_FTS_TEXT('e')}
        FROM events e
        WHERE e.type = 'activity' AND e.id > ? AND e.id <= ? AND e.timestamp < ?
      `).run(mark, through, cutoff).changes
      this.db.prepare(`
        INSERT INTO search_index_meta(key, value) VALUES ('activity_fts_pruned_through_id', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(through))
      return { deleted, through }
    })()
  }

  // A retried send is now ONE event, so its recipients come from that event's
  // recipient rows rather than from the several rows a fan-out used to leave.
  getChatTempIdResult(tempId) {
    if (!tempId) return null
    const rows = this.db.prepare(`
      SELECT e.id, ${FleetStore._TO_JSON('e')}
      FROM events e
      WHERE e.type = 'chat'
        AND json_extract(e.metadata, '$.client_temp_id') = ?
      ORDER BY e.id
    `).all(tempId)
    if (!rows.length) return null
    const hydrated = FleetStore.hydrateEvents(rows)
    return {
      eventIds: hydrated.map(row => Number(row.id)),
      recipients: [...new Set(hydrated.flatMap(row => row.recipients))],
      receipts: [],
    }
  }

  getChatRequestResult(requestKey, requestHash) {
    if (!requestKey) return null
    const row = this.db.prepare(`
      SELECT e.id, e.type, ${FleetStore._TO_JSON('e')}, e.metadata
      FROM events e
      WHERE (e.type = 'chat' OR (e.type = 'amend' AND json_extract(e.metadata, '$.client_temp_id') IS NULL))
        AND json_extract(e.metadata, '$.client_request_key') IS NOT NULL
        AND json_extract(e.metadata, '$.client_request_key') = ?
    `).get(requestKey)
    if (!row) return null
    const metadata = JSON.parse(row.metadata || '{}')
    if (metadata.client_request_hash !== requestHash) {
      return { conflict: true }
    }
    const [event] = FleetStore.hydrateEvents([row])
    return { recipients: event.recipients, result: row.type === 'amend'
      ? { ok: true, event_id: metadata.amends, amend_id: Number(row.id) }
      : { ok: true, event_ids: [Number(row.id)], recipients: event.recipients, receipts: [] } }
  }

  getTransportOperationResult(operationId, operationType) {
    if (!operationId) return null
    const row = this.db.prepare(`
      SELECT operation_type, status, terminal_kind, terminal_payload, completed_at
      FROM transport_operations
      WHERE operation_id = ?
    `).get(operationId)
    if (!row) return null
    if (row.operation_type !== operationType) {
      const error = new Error(`operation id ${operationId} was already used for ${row.operation_type}`)
      error.code = 'operation-id-conflict'
      throw error
    }
    if (row.status === 'accepted' || !row.terminal_kind) return null
    const payload = JSON.parse(row.terminal_payload)
    // A row whose payload was dropped for size has nothing to replay. Returning
    // null sends the caller down the ordinary re-execute path, the same one taken
    // when no row was ever written. Replaying the marker would hand the client an
    // object that looks like a result and isn't.
    if (payload && typeof payload === 'object' && payload[TRANSPORT_PAYLOAD_OMITTED]) return null
    return {
      kind: row.terminal_kind,
      payload,
      completedAt: row.completed_at,
    }
  }

  beginTransportOperation(envelope) {
    const operationId = envelope?.operation_id
    if (!operationId) return null
    const existing = this.db.prepare(`
      SELECT operation_type, delivery_class
      FROM transport_operations
      WHERE operation_id = ?
    `).get(operationId)
    if (existing && (
      existing.operation_type !== envelope.operation_type
      || existing.delivery_class !== envelope.delivery_class
    )) {
      const error = new Error(
        `operation id ${operationId} was already used for `
        + `${existing.delivery_class}:${existing.operation_type}`,
      )
      error.code = 'operation-id-conflict'
      throw error
    }
    this.db.prepare(`
      INSERT INTO transport_operations (
        operation_id, operation_type, delivery_class, sender, destination,
        parent_operation_id, created_at, attempt, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'accepted')
      ON CONFLICT(operation_id) DO UPDATE SET
        attempt = MAX(transport_operations.attempt, excluded.attempt)
    `).run(
      operationId,
      envelope.operation_type,
      envelope.delivery_class,
      envelope.sender || null,
      envelope.destination || null,
      envelope.parent_operation_id || null,
      envelope.created_at || new Date().toISOString(),
      Number(envelope.attempt) || 1,
    )
    return this.getTransportOperationStatus(operationId)
  }

  getTransportOperationStatus(operationId) {
    if (!operationId) return null
    const row = this.db.prepare(`
      SELECT *
      FROM transport_operations
      WHERE operation_id = ?
    `).get(operationId)
    if (!row) return null
    return {
      operation_id: row.operation_id,
      operation_type: row.operation_type,
      delivery_class: row.delivery_class,
      sender: row.sender,
      destination: row.destination,
      parent_operation_id: row.parent_operation_id,
      created_at: row.created_at,
      attempt: row.attempt,
      status: row.status,
      terminal_kind: row.terminal_kind,
      terminal_payload: row.terminal_payload ? JSON.parse(row.terminal_payload) : null,
      completed_at: row.completed_at,
    }
  }

  recordTransportOperationResult(operationId, operationType, kind, payload, envelope = null) {
    if (!operationId) return
    const terminalKind = kind === 'error' ? 'error' : 'result'
    let serialized = JSON.stringify(payload ?? null)

    // Oversized results are recorded WITHOUT their payload.
    //
    // This column stores a result so that a retry of the same operation_id can
    // be answered from it instead of re-executing (see
    // getTransportOperationResult and its use in handleFleetWsMessage). That
    // makes it an idempotency cache, not just an audit trail — so it cannot be
    // truncated in place: a retry would be replayed a mangled payload and
    // believe it.
    //
    // Instead, drop the payload and store a marker object in its place.
    // getTransportOperationResult recognises the marker and declines to replay,
    // so the operation re-executes — exactly what already happens for any
    // operation whose row was never written. Replay is an optimisation; losing
    // it for a handful of bulk reads costs one repeated query.
    //
    // The marker goes in the payload rather than in terminal_kind because that
    // column has a CHECK constraint (`terminal_kind IN ('result','error')`), and
    // widening a CHECK in SQLite means rebuilding the table — a 28 GB rewrite on
    // Skip's live database to fix a problem about disk space.
    //
    // Why this exists: on 2026-07-25 this table was 28.6 GB of a 40 GB volume
    // with ~7 hours of headroom, and 21.95 GB of that was 3,776 `store-agents`
    // rows averaging 5.81 MB each — the entire agent roster, stored as the
    // audit record of having asked for the agent roster. Nothing pruned it.
    if (serialized && serialized.length > TRANSPORT_PAYLOAD_MAX_BYTES) {
      serialized = JSON.stringify({
        [TRANSPORT_PAYLOAD_OMITTED]: true,
        reason: 'payload-too-large',
        bytes: serialized.length,
        limit: TRANSPORT_PAYLOAD_MAX_BYTES,
        operation_type: operationType,
      })
    }
    this.db.prepare(`
      INSERT INTO transport_operations (
        operation_id, operation_type, delivery_class, sender, destination,
        parent_operation_id, created_at, attempt, status,
        terminal_kind, terminal_payload, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET
        status = excluded.status,
        terminal_kind = excluded.terminal_kind,
        terminal_payload = excluded.terminal_payload,
        completed_at = excluded.completed_at,
        attempt = MAX(transport_operations.attempt, excluded.attempt)
    `).run(
      operationId,
      operationType,
      envelope?.delivery_class || 'durable',
      envelope?.sender || null,
      envelope?.destination || null,
      envelope?.parent_operation_id || null,
      envelope?.created_at || new Date().toISOString(),
      Number(envelope?.attempt) || 1,
      terminalKind === 'error' ? 'failed' : 'completed',
      terminalKind,
      serialized,
      new Date().toISOString(),
    )
    this._maybePruneTransportOperations()
  }

  pruneTransportOperations({
    now = new Date(),
    terminalRetentionHours = TRANSPORT_OPERATION_RETENTION_HOURS,
    acceptedRetentionHours = TRANSPORT_OPERATION_ACCEPTED_RETENTION_HOURS,
    batchMax = TRANSPORT_OPERATION_PRUNE_BATCH_MAX,
  } = {}) {
    const limit = Math.floor(Number(batchMax) || 0)
    if (limit <= 0) return { terminal: 0, accepted: 0 }

    let terminal = 0
    if (Number(terminalRetentionHours) > 0) {
      const cutoff = new Date(now.getTime() - Number(terminalRetentionHours) * 60 * 60 * 1000).toISOString()
      terminal = this.db.prepare(`
        DELETE FROM transport_operations
        WHERE operation_id IN (
          SELECT operation_id
          FROM transport_operations
          WHERE status IN ('completed', 'failed')
            AND completed_at IS NOT NULL
            AND completed_at < ?
          ORDER BY completed_at ASC
          LIMIT ?
        )
      `).run(cutoff, limit).changes
    }

    let accepted = 0
    if (terminal < limit && Number(acceptedRetentionHours) > 0) {
      const cutoff = new Date(now.getTime() - Number(acceptedRetentionHours) * 60 * 60 * 1000).toISOString()
      accepted = this.db.prepare(`
        DELETE FROM transport_operations
        WHERE operation_id IN (
          SELECT operation_id
          FROM transport_operations
          WHERE status = 'accepted'
            AND created_at < ?
          ORDER BY created_at ASC
          LIMIT ?
        )
      `).run(cutoff, limit - terminal).changes
    }

    return { terminal, accepted }
  }

  _maybePruneTransportOperations(nowMs = Date.now()) {
    if (TRANSPORT_OPERATION_PRUNE_INTERVAL_MS <= 0 || TRANSPORT_OPERATION_PRUNE_BATCH_MAX <= 0) return
    if (this._lastTransportOperationPruneAt && nowMs - this._lastTransportOperationPruneAt < TRANSPORT_OPERATION_PRUNE_INTERVAL_MS) return
    this._lastTransportOperationPruneAt = nowMs
    try {
      this.pruneTransportOperations({ now: new Date(nowMs) })
    } catch (e) {
      // Deliberately swallowed: this is an opportunistic prune riding on the
      // path that records a transport operation. Housekeeping must never fail
      // the operation it piggybacks on — a prune that doesn't happen costs some
      // disk until the next interval, while rethrowing here would break the
      // thing the caller actually came to do. Logged, not raised.
      console.warn(`[fleet-store] transport operation prune failed: ${e.message}`)
    }
  }

  getReportCloseOperationResult(operationId) {
    if (!operationId) return null
    const rows = this.db.prepare(`
      SELECT id, type, task_id
      FROM events
      WHERE type IN ('report', 'chat', 'task_done')
        AND json_extract(metadata, '$.client_operation_id') = ?
      ORDER BY id
    `).all(operationId)
    if (!rows.length) return null
    const report = rows.find(row => row.type === 'report') || null
    const chat = rows.find(row => row.type === 'chat') || null
    const close = rows.find(row => row.type === 'task_done') || null
    return {
      reportEventId: report ? Number(report.id) : null,
      chatEventId: chat ? Number(chat.id) : null,
      closeEventId: close ? Number(close.id) : null,
      taskId: close?.task_id || report?.task_id || null,
      eventIds: rows.map(row => Number(row.id)),
    }
  }

  getDelegateOperationResult(operationId) {
    if (!operationId) return null
    const events = this.db.prepare(`
      SELECT id, task_id
      FROM events
      WHERE type = 'delegate'
        AND json_extract(metadata, '$.client_operation_id') = ?
      ORDER BY id
    `).all(operationId)
    const task = this.db.prepare(`
      SELECT id
      FROM tasks
      WHERE json_extract(metadata, '$.client_operation_id') = ?
      ORDER BY delegated_at DESC
      LIMIT 1
    `).get(operationId)
    if (!events.length && !task) return null
    const event = events[0] || null
    return {
      delegateEventId: event ? Number(event.id) : null,
      taskId: event?.task_id || task?.id || null,
      eventIds: events.map(row => Number(row.id)),
    }
  }

  async share(event) {
    return this._insertEventRecord(event, { notify: true });
  }

  // ---- Convenience write methods (all call share() internally) ----

  chat(from, to, text, metadata, timestamp) {
    return this.share({ type: 'chat', from, to, text, metadata, unread: true, timestamp });
  }

  delegate(from, to, taskId, description, metadata, { unread = true } = {}) {
    return this.share({
      type: 'delegate', from, to, text: description,
      taskId, metadata, unread,
    });
  }

  taskDone(agentId, taskId, description, metadata) {
    return this.share({
      type: 'task_done', from: agentId, text: description,
      taskId, agentId, metadata, unread: false,
    });
  }

  taskUpdate(agentId, taskId, status, metadata) {
    return this.share({
      type: 'task_update', agentId, taskId,
      text: `status → ${status}`, metadata: { ...metadata, status },
    });
  }

  report(agentId, taskId, summary, metadata) {
    return this.share({
      type: 'report', from: agentId, text: summary,
      taskId, agentId, metadata,
    });
  }

  lifecycle(type, agentId, text, metadata) {
    return this.share({
      type: 'lifecycle', agentId, text: `${type}: ${text}`,
      metadata: { ...metadata, subtype: type },
    });
  }

  _initAgentRegistry() {
    this._agentRegistry = createLiveStore();
    this._aliveAgentRegistry = createLiveStore();
    this._agentById = this._agentRegistry.index('byId', a => a.id);
    this._agentByName = this._agentRegistry.index('byName', a => a.friendly_name || []);
    this._agentByLabel = this._agentRegistry.index('byLabel', a => labelsForAgent(a));
    this._aliveAgentById = this._aliveAgentRegistry.index('byId', a => a.id);
    this._aliveAgentByName = this._aliveAgentRegistry.index('byName', a => a.friendly_name || []);
    this._aliveAgentByLabel = this._aliveAgentRegistry.index('byLabel', a => labelsForAgent(a));
    this._aliveAgentRosterView = this._aliveAgentRegistry.view(
      () => true,
      { key: 'fleet-roster:alive', compare: compareAgentsForRoster }
    );
    this._agentRegistryLoaded = false;
    this._taskChanges = [];
    this._taskChangesOverflow = false;
    this._maxQueuedTaskChanges = 1000;
  }

  _ensureAgentRegistryLoaded() {
    if (this._agentRegistryLoaded) return;
    this._reloadAgentRegistry();
  }

  _reloadAgentRegistry() {
    if (!this._agentRegistry || !this._aliveAgentRegistry) return;
    const rows = this._getAliveAgents.all().map(r => this.projectAgentDaemonRoute(this._hydrateAgent(r)));
    const ids = new Set(rows.map(a => a.id));
    const aliveIds = new Set(rows.filter(isFleetRosterAgent).map(a => a.id));
    this._agentRegistry.bulk(s => {
      for (const a of rows) s.upsert(a);
      for (const a of s.all()) {
        if (!ids.has(a.id)) s.remove(a.id);
      }
    });
    this._aliveAgentRegistry.bulk(s => {
      for (const a of rows) {
        if (!isFleetRosterAgent(a)) s.remove(a.id);
        else s.upsert(a);
      }
      for (const a of s.all()) {
        if (!aliveIds.has(a.id)) s.remove(a.id);
      }
    });
    this._agentRegistryLoaded = true;
  }

  // Resolved-set caching rides this method. It is the ONE place every agent
  // mutation reaches — label add/remove, rename, death, mint, subscription —
  // which is why the cache needs no registry, journal or event stream of its
  // own. A 17th call site inherits invalidation for free; a mutation that
  // bypasses this one serves stale sets silently.
  _syncAgentRegistry(id, markTiming = null) {
    if (!id) return;
    // Before the registry guard below: an unloaded registry is not a reason to
    // keep a stale cache entry.
    this._invalidateResolvedSetsFor(id);
    markTiming?.('resolved_set_invalidation');
    if (!this._agentRegistry || !this._aliveAgentRegistry) return;
    const agent = this.getAgent(id);
    markTiming?.('registry_after_image_read');
    if (!agent) {
      this._agentRegistry.remove(id);
      markTiming?.('all_agent_registry_update');
      this._aliveAgentRegistry.remove(id);
      markTiming?.('alive_roster_registry_update');
      return agent;
    }
    this._agentRegistry.upsert(agent);
    markTiming?.('all_agent_registry_update');
    if (!isFleetRosterAgent(agent)) this._aliveAgentRegistry.remove(id);
    else this._aliveAgentRegistry.upsert(agent);
    markTiming?.('alive_roster_registry_update');
    return agent;
  }

  // ---- Resolved sets ----
  //
  // One question — which agents match this expression — answered once and held
  // until something an answer depends on changes. On a hit no per-literal SQL
  // runs at all, which is why there is no second cache under this one: a lower
  // tier would only be consulted on the path this already answered.
  //
  // What is NOT in the key is the point. The sender, the runtime projection and
  // the sort order all vary per call and are applied over the cached set on the
  // way out. Anything that varies per caller or per moment is a projection, not
  // a key component; treating one as a key component produces a cache that
  // cannot hit.
  //
  // Retention is by reference, with a bounded LRU underneath:
  //
  //   - a SUBSCRIPTION ref is held by something that wants to be TOLD — a chat
  //     filter someone has open, an agent subscription. It is maintained, and
  //     invalidation produces a delta, because the holder consumes the change
  //     rather than the value.
  //   - a PLAIN ref is pull. Correct on read, marked dirty by an event,
  //     recomputed on the next acquire.
  //   - at zero refs a set drops to the LRU dirty rather than maintained, and
  //     is evicted under the bound. Dropping an unreferenced dirty set is
  //     always safe: nobody can observe one without acquiring it, and acquiring
  //     recomputes. So there is no policy about what deserves caching — usage
  //     decides, and memory stays bounded however many expressions exist.
  //
  // Refcount is the ONLY thing that keeps a set maintained. A maintained set
  // cannot outlive its subscriber and go on computing deltas nobody reads,
  // because there is no other retention path — by construction rather than by
  // cleanup.
  static RESOLVED_SET_MAX_ENTRIES = 500
  static RESOLVED_SET_MAX_MEMBERS = 200

  // Acquire a reference to a resolved set. `kind` is 'plain' or 'subscription';
  // the difference is whether invalidation recomputes and emits a delta or
  // simply marks dirty. Release with `releaseResolvedSet(handle)`.
  // Three kinds, and the weak one is what keeps the scheme honest.
  //
  //   'subscription' — counted. Something that must be TOLD: maintained, and
  //                    invalidation produces a delta.
  //   'plain'        — counted. A holder that will read it again and wants it
  //                    to survive eviction until it lets go.
  //   'weak'         — UNCOUNTED. Names the set without retaining it.
  //
  // A stored subscription row is weak, and it has to be. Every agent is minted
  // with `to:me` and `to:my_labels`, so if a row counted, every agent in the
  // fleet would permanently pin two maintained sets: the refcount would stop
  // meaning anything, nothing would ever reach the LRU, and deltas would be
  // computed forever for agents that have been hibernating for a week. A row
  // that exists for everyone by construction is not evidence that anyone is
  // going to read it.
  //
  // What retains a weakly-referenced set is RECENCY. It is an ordinary cache
  // entry: correct on read, dirty on event, evicted when it falls out of the
  // bound. An active agent's sets stay warm because they keep being resolved;
  // a quiet agent's fall out, which is what should happen to them.
  acquireResolvedSet(ast, { kind = 'plain', onDelta = null, scope = null } = {}) {
    if (!this._resolvedSetCacheable(ast, scope)) return null
    const key = this._resolvedSetKey(ast, scope)
    if (kind === 'weak') return { key, kind, onDelta: null }
    if (!this._resolvedSetRefs) this._resolvedSetRefs = new Map()
    let ref = this._resolvedSetRefs.get(key)
    if (!ref) { ref = { key, count: 0, subscribers: new Set() }; this._resolvedSetRefs.set(key, ref) }
    ref.count += 1
    if (kind === 'subscription' && onDelta) ref.subscribers.add(onDelta)
    return { key, kind, onDelta }
  }

  releaseResolvedSet(handle) {
    if (handle?.kind === 'weak') return
    const ref = handle && this._resolvedSetRefs?.get(handle.key)
    if (!ref) return
    // Synchronous, and before anything else can run: a delta computed after
    // this point has no ref to deliver to and is discarded rather than
    // resurrecting the entry. A set reaching zero computes NO final delta — it
    // stops being maintained and drops to the LRU dirty.
    if (handle.onDelta) ref.subscribers.delete(handle.onDelta)
    ref.count -= 1
    if (ref.count <= 0) this._resolvedSetRefs.delete(handle.key)
  }

  _resolvedSetSubscribers(key) {
    return this._resolvedSetRefs?.get(key)?.subscribers ?? null
  }

  // The key carries the QUESTION as well as the expression, because `chief` has
  // more than one correct answer — who holds the name now, and every id it ever
  // pointed at. Only `members` is cached here; a span resolver keying into the
  // same map would silently receive membership.
  // `me` and `my_labels` have meaning in a SCOPE — they mean something only
  // relative to the agent the expression is being evaluated for. That makes the
  // scope part of the set's identity, not a reason to refuse it: the set is
  // (question, expression, scope), and two scopes are two sets rather than one
  // uncacheable one.
  //
  // This matters more than any other case. `to:my_labels` and `to:me` are the
  // two slots every agent is minted with, so they are the most common
  // expressions in the system — refusing them would have missed on almost
  // everything while appearing to work.
  _resolvedSetKey(ast, scope) {
    return `members ${scope || '-'} ${canonicalAstKey(ast)}`
  }

  // A scope-relative expression resolves through one agent's identity, so it
  // needs a scope to be answered at all — and to be cached.
  _resolvedSetNeedsScope(ast) {
    return astReadsSubscriberLabels(ast) || astReadsScopeIdentity(ast)
  }

  // Everything an entry's correctness rests on.
  //
  // For a scope-relative expression that is two levels, and both are ordinary
  // invalidation rather than anything new: the scope agent's OWN labels, because
  // `my_labels` resolves through them, and the membership of each label it
  // resolves to, because that is who the set then contains. Both are agent
  // mutations, and both already ride `_syncAgentRegistry`.
  _resolvedSetDependencies(ast, scope) {
    const terms = new Set(dependencyTerms(ast))
    if (scope) {
      terms.add(scope)
      if (astReadsSubscriberLabels(ast)) {
        const scopeAgent = this.getAgent(scope)
        if (scopeAgent) for (const label of labelsForAgent(scopeAgent)) terms.add(label)
      }
    }
    return terms
  }

  // There are no special terms.
  //
  // A term names a dependency, an event changes something, and an entry whose
  // dependencies intersect that change dies. `awake` is not an exception:
  // wake and hibernate are recorded in `runtime_status_history`, and BOTH
  // liveness paths already call `_syncAgentRegistry` — `refreshAgentLiveness`
  // and the durable transition above it, which carries a comment saying in as
  // many words that a status change is a labelling event. So a liveness change
  // invalidates entries naming `awake` through the same hook a relabelling uses,
  // and costs nothing for the entries that don't name it.
  //
  // The one expression that cannot be cached is the EMPTY one. It matches
  // everything and names no terms, so its dependency set is empty — and an empty
  // dependency set is one that nothing can ever invalidate, which would pin the
  // whole fleet permanently. That is an absence of dependencies, not a special
  // kind of term.
  _resolvedSetCacheable(ast, scope) {
    if (!ast) return false
    if (this._resolvedSetNeedsScope(ast) && !scope) return false
    return true
  }

  _resolvedSetGet(ast, scope = null) {
    if (!this._resolvedSetCache || !this._resolvedSetCacheable(ast, scope)) return null
    const key = this._resolvedSetKey(ast, scope)
    const hit = this._resolvedSetCache.get(key)
    if (!hit) return null
    this._resolvedSetCache.delete(key)
    this._resolvedSetCache.set(key, hit)
    return hit.members
  }

  _resolvedSetSet(ast, members, scope = null) {
    if (!this._resolvedSetCacheable(ast, scope)) return
    // A set too big to be worth holding is also the one most likely to be a
    // one-off. Refusing it keeps the bound a count of entries rather than an
    // estimate of memory, which is a number nobody can tune from observation.
    if (members.length > FleetStore.RESOLVED_SET_MAX_MEMBERS) return
    if (!this._resolvedSetCache) {
      this._resolvedSetCache = new Map()
      this._resolvedSetKeysByTerm = new Map()
      this._resolvedSetKeysByAgent = new Map()
    }
    const key = this._resolvedSetKey(ast, scope)
    // The expression is stored beside its answer because a subscription ref has
    // to RECOMPUTE on invalidation to produce a delta, and the key is a
    // serialisation rather than something you can resolve from.
    this._resolvedSetCache.set(key, { ast, members, scope })
    // Indexed two ways, and both are needed for the same reason the literal
    // tier needs them: by the terms the expression DEPENDS on — negated ones
    // included, since `awake & !goose` changes when goose is relabelled — and
    // by the agents currently in it, which is the only record of what the set
    // looked like before a change removes an agent's claim to it.
    for (const term of this._resolvedSetDependencies(ast, scope)) {
      let keys = this._resolvedSetKeysByTerm.get(term)
      if (!keys) { keys = new Set(); this._resolvedSetKeysByTerm.set(term, keys) }
      keys.add(key)
    }
    for (const agent of members) {
      let keys = this._resolvedSetKeysByAgent.get(agent.id)
      if (!keys) { keys = new Set(); this._resolvedSetKeysByAgent.set(agent.id, keys) }
      keys.add(key)
    }
    // Evict the oldest UNREFERENCED entry. A referenced set is held by someone
    // who will read it, so evicting it would guarantee a recompute rather than
    // save one; only the zero-ref tail is eviction's business. If everything is
    // referenced there is nothing to evict and the bound yields — refs, not the
    // bound, decide what is retained.
    if (this._resolvedSetCache.size > FleetStore.RESOLVED_SET_MAX_ENTRIES) {
      for (const candidate of this._resolvedSetCache.keys()) {
        if (this._resolvedSetCache.size <= FleetStore.RESOLVED_SET_MAX_ENTRIES) break
        if (this._resolvedSetRefs?.get(candidate)?.count > 0) continue
        this._dropResolvedSetEntry(candidate)
      }
    }
  }

  _dropResolvedSetEntry(key) {
    if (!this._resolvedSetCache?.has(key)) return
    this._resolvedSetCache.delete(key)
    for (const keys of this._resolvedSetKeysByTerm.values()) keys.delete(key)
    for (const keys of this._resolvedSetKeysByAgent.values()) keys.delete(key)
  }

  _invalidateResolvedSetsFor(id) {
    if (!this._resolvedSetCache?.size) return
    // BEFORE ∪ AFTER again, for the same reason as the literal tier: an agent
    // that just lost a label no longer names the set it has to be removed from.
    const stale = new Set(this._resolvedSetKeysByAgent?.get(id) || [])
    const agent = this.getAgent(id)
    if (agent) for (const term of labelsForAgent(agent)) {
      for (const key of this._resolvedSetKeysByTerm?.get(term) || []) stale.add(key)
    }
    // Re-entrancy guard: recomputing below re-enters resolution, and a
    // subscriber callback may itself touch the store. Without this a single
    // mutation could cascade through its own deltas.
    if (this._resolvedSetInvalidating) {
      for (const key of stale) this._dropResolvedSetEntry(key)
      return
    }
    this._resolvedSetInvalidating = true
    try {
      for (const key of stale) {
        const before = this._resolvedSetCache.get(key)
        const subscribers = this._resolvedSetSubscribers(key)
        this._dropResolvedSetEntry(key)
        // A plain ref is pull: dropping it IS marking it dirty, and the next
        // acquire recomputes. Only a subscription ref is told.
        if (!subscribers?.size || !before?.ast) continue
        const beforeIds = before.members.map(agent => agent.id)
        const afterIds = this.resolveChatRecipients(before.ast, { scope: before.scope })
        const added = afterIds.filter(agentId => !beforeIds.includes(agentId))
        const removed = beforeIds.filter(agentId => !afterIds.includes(agentId))
        if (!added.length && !removed.length) continue
        for (const notify of subscribers) {
          // One subscriber throwing must not stop the others being told, and
          // must not leave the store mid-invalidation.
          try { notify({ added, removed, members: afterIds }) } catch { /* subscriber's problem */ }
        }
      }
    } finally {
      this._resolvedSetInvalidating = false
    }
  }

  resolveChatRecipients(filterAst, { from = null, filter = '', runtimeProjections = {}, includeSelf = false } = {}) {
    const runtimeById = new Map(this._runtimeStatusByAgent || [])
    for (const [id, status] of Object.entries(runtimeProjections || {})) runtimeById.set(id, status)
    const runtimeProjection = id => runtimeById.get(id) || null
    // A runtime status is a fact about this moment, not about membership, so it
    // is applied on the way out and never stored.
    const project = agent => ({
      ...agent,
      runtime_status: runtimeProjection(agent.id) || agent.runtime_status || null,
    })
    const hydrateCandidates = rows => rows
      .map(row => this.projectAgentDaemonRoute(this._hydrateAgent(row)))
      .filter(isFleetRosterAgent)
    // Self-delivery escape hatch for mailbox completions (screenshot): the
    // completion is addressed owner→owner and the sender exclusion would
    // resolve it to nobody. Admissible only when the sender is the SOLE
    // member — a group fan-out never gains its sender through this flag,
    // with or without it.
    const finalizeRecipients = (list) => {
      const projected = list.map(project)
      const others = projected.filter(a => a.id !== from)
      if (others.length > 0 || !includeSelf) {
        return others.sort(compareAgentsForRoster).map(a => a.id)
      }
      const self = projected.find(a => a.id === from)
      return self ? [self.id] : []
    }
    const candidatesForLiteral = (label) => {
      if (PSEUDO_LABELS.includes(label)) {
        const ids = [...runtimeById.keys()]
        if (ids.length === 0) return []
        return this.getAgentsByIds(ids).filter(isFleetRosterAgent)
      }
      const rows = this.db.prepare(`
        SELECT ${this._AGENT_SELECT} ${this._AGENT_JOIN}
        WHERE agents.dead = 0
          AND COALESCE(json_extract(agents.metadata, '$.shell'), 0) != 1
          AND (
            agents.id = @label
            OR agents.friendly_name = @label
            OR EXISTS (
              SELECT 1
              FROM json_each(COALESCE(agents.labels, '[]'))
              WHERE value = @label
            )
          )
        ORDER BY agents.last_seen DESC
      `).all({ label })
      return hydrateCandidates(rows)
    }
    const indexedCandidates = (ast) => {
      const fromLabel = (label) => {
        return new Map(candidatesForLiteral(label).map(agent => [agent.id, agent]))
      }
      const intersect = (a, b) => {
        if (!a) return b
        if (!b) return a
        const out = new Map()
        const [small, large] = a.size <= b.size ? [a, b] : [b, a]
        for (const [id, agent] of small) if (large.has(id)) out.set(id, agent)
        return out
      }
      const union = (a, b) => {
        if (!a || !b) return null
        return new Map([...a, ...b])
      }
      // The traversal is shared with search's span resolver; only the leaf
      // meaning and the set type differ. `not` stays unevaluated here — this
      // resolver has no negation, and `walkAgentSetExpr` hands `negate` the
      // node rather than a walked child precisely so it cannot acquire one by
      // accident.
      return walkAgentSetExpr(ast, {
        leaf: node => fromLabel(node.v),
        intersect,
        union,
        empty: null,
      })
    }
    const literal = astLiteral(filterAst);
    if (literal) {
      const cachedMembers = this._resolvedSetGet(filterAst)
      if (cachedMembers) {
        return finalizeRecipients(cachedMembers);
      }
      const found = new Map();
      for (const agent of candidatesForLiteral(literal)) {
        // Tested through the projection, stored without it.
        if (labelsForAgent(project(agent)).includes(literal)) found.set(agent.id, agent);
      }
      // Addressing one agent by name or id, and the registries have nothing.
      //
      // The registries are built from _getAliveAgents, which excludes rows still
      // carrying the mint's shell flag — an agent whose login never completed. That
      // predicate is the ROSTER's question (is this one of the three runtime states)
      // and it is the wrong question here: "not running" is not "does not exist".
      // A hibernating agent is not running either, and chat to it is accepted and
      // waits. AGENTS.md: "Messaging is not gated on recipient wake state; delivery
      // queues or bounces at the messaging layer." A shell was bouncing instead, so
      // addressing an agent that plainly exists returned "No recipients matched" —
      // which is how Skip lost a worker whose exact friendly name he had.
      //
      // Only on an empty result, so this cannot change any resolution that already
      // succeeds. `findAgent` prefers the live holder and falls back to a dead one
      // only when no living agent holds the name — the live-preferring singleton,
      // so a dead twin sharing a live name cannot double-fan the send (the live
      // match above already won). A dead sole holder IS addressed: death stops
      // delivery, not addressing, and the send records a receipt stating the
      // message will not be delivered. Filter expressions keep excluding dead;
      // only this direct-name fallback reaches them.
      if (found.size === 0) {
        const stored = this.findAgent(literal);
        // `stored.id !== from` used to be tested here too. The projection below
        // removes the sender anyway, so the two were the same exclusion written
        // twice — and having it here made membership depend on the caller,
        // which is exactly what must not go in a cached set.
        if (stored) found.set(stored.id, stored);
      }
      const literalMembers = [...found.values()];
      this._resolvedSetSet(filterAst, literalMembers);
      return finalizeRecipients(literalMembers);
    }

    // Membership and the caller's view of it are two different operations, and
    // they used to share one `.filter()`. `evalExpr` decides who is in the set;
    // `id !== from` is this caller being excluded from their own send, and the
    // runtime projection and sort are likewise per-call. Only the first is the
    // set, so only the first is cached — putting `from` in the key would make
    // this a per-reader cache that misses far more often than it hits.
    let members = this._resolvedSetGet(filterAst)
    if (!members) {
      const indexed = indexedCandidates(filterAst)
      const candidates = indexed ? [...indexed.values()] : (() => {
        this._ensureAgentRegistryLoaded()
        return this._aliveAgentRegistry.all()
      })()
      // Tested through the projection, stored without it: a runtime status is
      // a fact about this moment, not about membership, so a cached entry must
      // not carry one. Expressions that DO read runtime status are refused by
      // `_resolvedSetSet` rather than handled here.
      members = candidates.filter(agent => evalExpr(filterAst, labelsForAgent(project(agent))))
      this._resolvedSetSet(filterAst, members)
    }

    return finalizeRecipients(members);
  }

  // ---- Agent state management ----

  // When this agent most recently ENTERED `status`, as an ISO string, or null.
  //
  // Exists because `agents.last_seen` cannot answer "how long was it away".
  // That column is rewritten on the way back in — before the returning agent
  // logs in — so by the time anything asks, the absence it is supposed to
  // measure has already been erased. The span history is not rewritten by the
  // wake, which is what makes it the thing that still knows.
  lastRuntimeStatusSince(agentId, status) {
    if (!agentId || !status) return null;
    return this._lastRuntimeStatusSince.get(String(agentId), String(status))?.from_ts || null;
  }

  getAgentDaemonRoute(agentId) {
    return this._getAgentDaemonRoute.get(agentId) || null;
  }

  createNativeSubagentNotification({ eventId, parentAgentId, childAgentId, senderAgentId = null, createdAt = new Date().toISOString() }) {
    this.db.prepare(`
      INSERT INTO native_subagent_notifications (
        event_id, parent_agent_id, child_agent_id, sender_agent_id, created_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO NOTHING
    `).run(eventId, parentAgentId, childAgentId, senderAgentId, createdAt);
    return this.db.prepare(`
      SELECT event_id, parent_agent_id, child_agent_id, sender_agent_id, created_at, acknowledged_at
      FROM native_subagent_notifications WHERE event_id = ?
    `).get(eventId) || null;
  }

  getPendingNativeSubagentNotifications(parentAgentId) {
    return this.db.prepare(`
      SELECT
        n.event_id,
        n.parent_agent_id,
        n.child_agent_id,
        n.sender_agent_id,
        n.created_at,
        child.friendly_name AS child_name,
        sender.friendly_name AS sender_name
      FROM native_subagent_notifications n
      LEFT JOIN agents child ON child.id = n.child_agent_id
      LEFT JOIN agents sender ON sender.id = n.sender_agent_id
      WHERE n.parent_agent_id = ? AND n.acknowledged_at IS NULL
      ORDER BY n.event_id ASC
    `).all(parentAgentId);
  }

  acknowledgeNativeSubagentNotifications(parentAgentId, childAgentId, eventIds = [], acknowledgedAt = new Date().toISOString()) {
    const ids = [...new Set(Array.isArray(eventIds) ? eventIds : [])].filter(Number.isSafeInteger);
    if (!ids.length) return { acknowledged: 0 };
    const result = this.db.prepare(`
      UPDATE native_subagent_notifications
      SET acknowledged_at = ?
      WHERE parent_agent_id = ? AND child_agent_id = ? AND acknowledged_at IS NULL
        AND event_id IN (${ids.map(() => '?').join(',')})
        AND EXISTS (SELECT 1 FROM recipients r
          WHERE r.event_id = native_subagent_notifications.event_id
            AND r.agent_id = child_agent_id AND r.read = 1)
    `).run(acknowledgedAt, parentAgentId, childAgentId, ...ids);
    return { acknowledged: Number(result.changes || 0) };
  }

  getHostedEventSubscription(id) {
    const row = this.db.prepare('SELECT record_json FROM hosted_event_subscriptions WHERE id = ?').get(id);
    return row ? JSON.parse(row.record_json) : null;
  }

  listHostedEventSubscriptions(recipientId, bindingKey) {
    return this.db.prepare('SELECT record_json FROM hosted_event_subscriptions WHERE recipient_id = ? AND binding_key = ? ORDER BY id')
      .all(recipientId, bindingKey).map(row => JSON.parse(row.record_json));
  }

  putHostedEventSubscription(row) {
    this.db.prepare(`INSERT INTO hosted_event_subscriptions (id, recipient_id, binding_key, record_json)
      VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      recipient_id = excluded.recipient_id, binding_key = excluded.binding_key, record_json = excluded.record_json`)
      .run(row.id, row.recipient_id, row.binding_key, JSON.stringify(row));
    return { id: row.id };
  }

  // Choose this binding's callback: store the row and retire every other for
  // the same binding, in one transaction. Writing the replacement and deleting
  // its predecessor as two calls leaves a window where a crash strands both,
  // and one callback per binding then stops being true of the rows.
  replaceHostedEventSubscription(row) {
    return this.db.transaction(() => {
      this.db.prepare(`INSERT INTO hosted_event_subscriptions (id, recipient_id, binding_key, record_json)
        VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
        recipient_id = excluded.recipient_id, binding_key = excluded.binding_key, record_json = excluded.record_json`)
        .run(row.id, row.recipient_id, row.binding_key, JSON.stringify(row));
      const retired = this.db.prepare('DELETE FROM hosted_event_subscriptions WHERE binding_key = ? AND id != ?')
        .run(row.binding_key, row.id).changes;
      return { id: row.id, retired };
    })();
  }

  removeHostedEventSubscription(id, bindingKey) {
    return this.db.prepare('DELETE FROM hosted_event_subscriptions WHERE id = ? AND binding_key = ?').run(id, bindingKey).changes;
  }

  getAgentDaemonRoutes(agentIds) {
    const ids = [...new Set((agentIds || []).filter(Boolean))];
    const routes = new Map();
    if (!ids.length) return routes;
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.prepare(
      `SELECT agent_id, daemon_key FROM agent_daemon_routes WHERE agent_id IN (${placeholders})`
    ).all(...ids);
    for (const row of rows) routes.set(row.agent_id, row);
    return routes;
  }

  setAgentDaemonRoute(agentId, daemonKey) {
    if (!agentId || !daemonKey) throw new Error('agent daemon route requires agentId and daemonKey');
    this._setAgentDaemonRoute.run(String(agentId), String(daemonKey));
    this._bustAgentsCache();
    this._syncAgentRegistry(agentId);
    return this.getAgentDaemonRoute(agentId);
  }

  // Called only after the cloud join service obtains native ownership proof.
  // Recheck the exact association and route in the store's existing writer so
  // network time cannot turn verification into an overwrite of newer state.
  reassociateCloudAgent({ agentId, sessionId, fromMachine, toMachine, expectedRoute }) {
    const result = this.db.transaction(() => {
      const agent = this.getAgent(agentId);
      const route = this.getAgentDaemonRoute(agentId);
      const holders = this.getAgentsByCloudSession(sessionId);
      if (!agent || agent.dead || agent.human || holders.length !== 1 || holders[0].id !== agentId
        || agent.metadata?.cloud_session_id !== sessionId || agent.metadata?.cloud_machine !== fromMachine
        || route?.daemon_key !== expectedRoute || !expectedRoute.startsWith(`${fromMachine}:`)) {
        throw new Error('Cloud association or route changed during ownership verification; nothing changed');
      }
      const daemonKey = `${toMachine}${expectedRoute.slice(fromMachine.length)}`;
      this.db.prepare('UPDATE agents SET metadata = ? WHERE id = ?')
        .run(JSON.stringify({ ...agent.metadata, cloud_machine: toMachine }), agentId);
      this._setAgentDaemonRoute.run(agentId, daemonKey);
      return { agentId, daemonKey };
    }).immediate();
    this._bustAgentsCache();
    this._syncAgentRegistry(agentId);
    return result;
  }

  commitCloudAgentLogin({ agent, expectedMachine, expectedSession, daemonKey }) {
    try {
      this.db.transaction(() => {
        const current = this.getAgent(agent.id);
        if (!current || current.dead || current.metadata?.cloud_machine !== expectedMachine
          || current.metadata?.cloud_session_id !== expectedSession
          || agent.metadata?.cloud_machine !== expectedMachine || agent.metadata?.cloud_session_id !== expectedSession
          || !daemonKey.startsWith(`${expectedMachine}:`)) {
          throw new Error('Cloud association changed during login; retry login without changing the association');
        }
        // The check and both writes share the existing store writer. A login
        // snapshot taken before an ownership correction cannot undo it later.
        this._setAgentDaemonRoute.run(agent.id, daemonKey);
        this.upsertAgent(agent);
      }).immediate();
    } catch (error) {
      // upsertAgent maintains the registry too; restore its after-image if the
      // enclosing transaction rolled back after a nested write.
      this._syncAgentRegistry(agent.id);
      throw error;
    }
    this._bustAgentsCache();
    this._syncAgentRegistry(agent.id);
    return this.getAgent(agent.id);
  }

  // With an account, the account's label wins over the conversation's: every
  // conversation of one account reaches one recipient. A conversation's own
  // row without an account takes this one; a row already holding another
  // account refuses. Without an account, the conversation selects as before.
  // An account whose label is dead or revoked is never locked out: the dead
  // label stays as it is, and the account moves to a fresh label. When the
  // call comes from the dead label's own (tombstoned) conversation, the fresh
  // label's selector is derived from that conversation and the dead recipient,
  // and its recipient id from that selector, here in the store, so it stays
  // reproducible on restart. Everything crossing the worker boundary is data:
  // the answer is the label's recipient id, its selector, and whether that
  // selector was derived rather than the caller's own.
  resolveHostedOwnerLabel({ namespace, owner, selectorHash, accountHash = null, recipientId, template, maxMembers }) {
    return this.db.transaction(() => {
      const usable = row => {
        const agent = this.getAgent(row.recipient_id);
        return !row.revoked_at && !!agent && !agent.dead && isDeepStrictEqual(JSON.parse(row.template_json), template);
      };
      if (accountHash) {
        const account = this.db.prepare('SELECT * FROM hosted_owner_labels WHERE namespace = ? AND owner = ? AND account_hash = ?').get(namespace, owner, accountHash);
        if (account && usable(account)) return { recipientId: account.recipient_id, selectorHash: account.selector_hash, derived: false };
        if (account) this.db.prepare('UPDATE hosted_owner_labels SET account_hash = NULL WHERE recipient_id = ?').run(account.recipient_id);
      }
      let prior = this.db.prepare('SELECT * FROM hosted_owner_labels WHERE namespace = ? AND owner = ? AND selector_hash = ?').get(namespace, owner, selectorHash);
      const templateJson = JSON.stringify(template);
      let derived = false;
      while (prior && !usable(prior) && accountHash) {
        selectorHash = crypto.createHash('sha256').update(JSON.stringify([selectorHash, prior.recipient_id])).digest('hex');
        recipientId = ownerLabelRecipientId(namespace, owner, selectorHash);
        derived = true;
        prior = this.db.prepare('SELECT * FROM hosted_owner_labels WHERE namespace = ? AND owner = ? AND selector_hash = ?').get(namespace, owner, selectorHash);
      }
      if (prior) {
        if (!usable(prior)) return null;
        if (accountHash && prior.account_hash && prior.account_hash !== accountHash) return null;
        if (accountHash && !prior.account_hash) {
          this.db.prepare('UPDATE hosted_owner_labels SET account_hash = ? WHERE namespace = ? AND owner = ? AND selector_hash = ?').run(accountHash, namespace, owner, selectorHash);
        }
        return { recipientId: prior.recipient_id, selectorHash, derived };
      }
      const count = this.db.prepare('SELECT count(*) AS n FROM hosted_owner_labels WHERE namespace = ? AND owner = ?').get(namespace, owner).n;
      if (count >= maxMembers || this.getAgent(recipientId)
        || this.db.prepare('SELECT id FROM agents WHERE friendly_name = ?').get(recipientId.slice(6))) return null;
      const createdAt = new Date().toISOString();
      this.db.prepare('INSERT INTO hosted_owner_labels (namespace, owner, selector_hash, account_hash, recipient_id, template_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(namespace, owner, selectorHash, accountHash, recipientId, templateJson, createdAt);
      this.upsertAgent({ id: recipientId, friendly_name: recipientId.slice(6), human: false, dead: false,
        registered_at: createdAt, metadata: { owner_controlled_label: { namespace, owner, selectorHash, templateRecipientId: template.recipientId, attested: false } } });
      if (!this.getAgent(recipientId)) throw new Error('Owner label registration failed');
      this._reseedMandatoryDeliverySlots(recipientId);
      return { recipientId, selectorHash, derived };
    }).immediate();
  }

  hostedOwnerLabelActive(recipientId) {
    const row = this.db.prepare('SELECT revoked_at FROM hosted_owner_labels WHERE recipient_id = ?').get(recipientId);
    return !!row && !row.revoked_at;
  }

  // Every live owner label, so a restarting server can rebuild the in-memory
  // bindings it already registered instead of waiting for each conversation to
  // come back and re-enroll. Revoked and dead rows stay out.
  listHostedOwnerLabels(namespace) {
    return this.db.prepare('SELECT namespace, owner, selector_hash, account_hash, recipient_id, template_json FROM hosted_owner_labels WHERE namespace = ? AND revoked_at IS NULL ORDER BY created_at')
      .all(namespace)
      .map(row => ({ namespace: row.namespace, owner: row.owner, selectorHash: row.selector_hash, accountHash: row.account_hash,
        recipientId: row.recipient_id, template: JSON.parse(row.template_json) }))
      .filter(row => { const agent = this.getAgent(row.recipientId); return !!agent && !agent.dead; });
  }

  // Every stored callback, for the re-verification sweep. It reads rows the
  // sweep must consider, including ones already past expires_at, because the
  // sweep decides what to do with them.
  listAllHostedEventSubscriptions() {
    return this.db.prepare('SELECT record_json FROM hosted_event_subscriptions ORDER BY id')
      .all().map(row => JSON.parse(row.record_json));
  }

  // Interaction mode: the SERVER is the authority, and these are the only
  // writers of it.
  //
  // It lives under `metadata.interactionMode` on the agents row rather than in
  // a new table, because that row already survives restart and compaction and
  // is already the thing the daemon reads per machine. The daemon mirrors it
  // into a per-agent local file that the enforcing hook reads; the hook never
  // calls the server, so no tool call depends on reaching it.
  //
  // Deliberately NOT routed through upsertAgent: a mode is authority state, and
  // the ordinary agent-upsert path is reachable by an agent describing itself.
  // The revision is monotonic per agent so a mirrored file can be told to be
  // stale, which is what lets the UI show "pending" rather than claiming a mode
  // the machine has not applied yet.
  setAgentInteractionMode(agentId, mode, { setBy = null } = {}) {
    const id = String(agentId || '').trim();
    if (!id) throw new Error('setAgentInteractionMode requires an agent id');
    if (!INTERACTION_MODES.includes(mode)) {
      throw new Error(`interaction mode must be one of ${INTERACTION_MODES.join(', ')}, got ${JSON.stringify(mode)}`);
    }
    const current = this.getAgentInteractionMode(id);
    const next = {
      mode,
      revision: (Number(current?.revision) || 0) + 1,
      setBy: setBy || 'server',
      at: new Date().toISOString(),
    };
    const changed = this.db.prepare(
      `UPDATE agents
          SET metadata = json_set(COALESCE(metadata, '{}'), '$.interactionMode', json(?))
        WHERE id = ?`
    ).run(JSON.stringify(next), id).changes;
    if (!changed) throw new Error(`no agent row for ${id}; refusing to create one from a mode change`);
    this._bustAgentsCache();
    this._syncAgentRegistry(id);
    return next;
  }

  getAgentInteractionMode(agentId) {
    const id = String(agentId || '').trim();
    if (!id) return null;
    const row = this.db.prepare(
      `SELECT json_extract(metadata, '$.interactionMode') AS m FROM agents WHERE id = ?`
    ).get(id);
    if (!row?.m) return null;
    try {
      const parsed = JSON.parse(row.m);
      return INTERACTION_MODES.includes(parsed?.mode) ? parsed : null;
    } catch {
      return null;
    }
  }

  // Every live agent's mode on one daemon, for the daemon's rebuild after a
  // restart. Dead agents are excluded: death frees the name and stops delivery,
  // so rebuilding their files would grow the directory forever.
  interactionModesForDaemon(daemonKey) {
    const key = String(daemonKey || '').trim();
    if (!key) return [];
    const rows = this.db.prepare(
      `SELECT agents.id AS fleetId,
              json_extract(agents.metadata, '$.interactionMode') AS m
         FROM agents
         JOIN agent_daemon_routes route ON route.agent_id = agents.id
        WHERE agents.dead = 0 AND agents.human = 0 AND route.daemon_key = ?`
    ).all(key);
    const out = [];
    for (const row of rows) {
      if (!row.m) continue;
      let parsed;
      try { parsed = JSON.parse(row.m); } catch { continue; }
      if (!INTERACTION_MODES.includes(parsed?.mode)) continue;
      out.push({ fleetId: row.fleetId, mode: parsed.mode, revision: parsed.revision ?? null });
    }
    return out;
  }

  upsertAgent(agent, { allowProtectedAgentFields = false } = {}) {
    try {
      if (!allowProtectedAgentFields) {
        agent = withoutProtectedAgentFields(agent);
      }
      // An agent must not hold a label equal to a live agent's friendly_name —
      // DNF chat routing treats friendly_names and labels equivalently, so a
      // colliding label shadows the named agent and breaks filter-by-label.
      // Strip such labels at write time (only when labels are actually being set).
      if (Array.isArray(agent.labels) && agent.labels.length) {
        const current = this._getAgent.get(agent.id);
        const taken = new Set(
          this.db.prepare(
            'SELECT friendly_name FROM agents WHERE dead = 0 AND friendly_name IS NOT NULL AND id != ?'
          ).all(agent.id || '').map(r => r.friendly_name)
        );
        const ownName = agent.friendly_name || current?.friendly_name || null;
        if (ownName) taken.add(ownName);
        // Same strip, second reason: a singleton label another living agent
        // already holds. Without this, register and login are a way around the
        // rule mutateAgentLabels enforces — one rule, two code paths, which is
        // how the friendly-name half of this gate drifted in the first place.
        for (const row of this.db.prepare(`
          SELECT DISTINCT je.value AS label
          FROM agents, json_each(COALESCE(agents.labels, '[]')) je
          JOIN label_definitions d ON d.label = je.value AND d.singleton = 1
          WHERE agents.dead = 0 AND agents.id != ?
        `).all(agent.id || '')) taken.add(row.label);
        // `me` and `my_labels` are routing words, not stored tags — refused
        // on the mutate path, stripped here so register/login cannot smuggle
        // them in either.
        const reservedRouting = new Set(['me', 'my_labels']);
        const filteredRouting = agent.labels.filter(l => !reservedRouting.has(l));
        if (filteredRouting.length !== agent.labels.length) {
          const dropped = agent.labels.filter(l => reservedRouting.has(l));
          console.log(`[fleet-store] stripped reserved routing label(s) from ${agent.id}: ${dropped.join(', ')}`);
        }
        const filtered = filteredRouting.filter(l => !taken.has(l));
        if (filtered.length !== filteredRouting.length) {
          const dropped = filteredRouting.filter(l => taken.has(l));
          console.log(`[fleet-store] stripped label(s) held by another living agent as a name or a singleton label from ${agent.id}: ${dropped.join(', ')}`);
          agent = { ...agent, labels: filtered };
        } else if (filtered.length !== agent.labels.length) {
          agent = { ...agent, labels: filtered };
        }
      }
      // The one-namespace rule for the name itself, not just the labels:
      // register/login write friendly_name straight through this path, so a
      // reserved routing word (`me`, `my_labels`, a pseudo-label) or a live
      // label would otherwise store with no error and no index to catch it.
      // Same gate the rename path uses; self-exempt via excludeId.
      if (agent.friendly_name) {
        const collisions = this.checkNameAvailable([agent.friendly_name], { excludeId: agent.id, asFriendlyName: true });
        if (collisions.length) throw new Error(this.labelCollisionMessage(collisions));
      }
      const before = this._getAgent.get(agent.id);
      const hasLabels = Object.prototype.hasOwnProperty.call(agent, 'labels');
      const nextLabels = hasLabels ? this._normalizeCompleteLabels(agent.labels) : null;
      const labelsChanged = hasLabels
        && JSON.stringify(nextLabels) !== (before?.labels || '[]');
      if (hasLabels) {
        let beforeLabels = [];
        try { beforeLabels = JSON.parse(before?.labels || '[]'); } catch { beforeLabels = []; }
        this._assertSingletonLabelsAvailable(nextLabels.filter(label => !beforeLabels.includes(label)), agent.id);
      }
      let insertedEvent = null;
      this.db.transaction(() => {
        if (agent.dead) this.db.prepare('UPDATE hosted_owner_labels SET revoked_at = COALESCE(revoked_at, ?) WHERE recipient_id = ?').run(new Date().toISOString(), agent.id);
        this._upsertAgent.run(
          agent.id,
          agent.parent_agent_id || null,
          agent.friendly_name || null,
          serializePrettyName(agent.pretty_name),
          hasLabels ? JSON.stringify(nextLabels) : null,
          agent.registered_at || null,
          agent.last_seen || new Date().toISOString(),
          agent.dead ? 1 : 0,
          agent.human ? 1 : 0,
          agent.is_manager ? 1 : 0,
          agent.metadata ? JSON.stringify(agent.metadata) : null
        );
        if (!before || labelsChanged) {
          // First appearance of a label is its creation, whichever path it
          // arrives on. Registering one defines it non-singleton; only an
          // explicit request makes a singleton, and that request cannot reach
          // here — this path has no way to express one.
          this._ensureLabelDefinitions(nextLabels || [], { actorId: agent.id });
          const timestamp = !before
            ? (agent.registered_at || new Date().toISOString())
            : new Date().toISOString();
          insertedEvent = this._insertLabelStateEvent({
            type: before ? 'label' : 'register',
            agentId: agent.id,
            actorId: agent.id,
            labels: nextLabels || [],
            operation: before ? 'replace' : 'register',
            timestamp,
          });
          this._rebuildLabelHistoryForAgent(agent.id);
        }
        // Register and login both write `dead = false` straight through this
        // path — neither goes through markAlive — so a dead row revived here
        // keeps its cleared flag and loses the reseed markAlive would have done.
        // Death ended every subscription; without this the revived row reads
        // not-dead with zero live rows, and `reanimate` then refuses `not dead`
        // on an agent that still cannot be reached. Fires only on an actual
        // dead→live edge, idempotent on (owner, query), so a live re-register
        // changes nothing. Inside this same transaction, not after it: the
        // upsert and both reseeds commit or roll back together, so a reseed
        // failure cannot leave the row alive with zero mandatory rows.
        if (before?.dead && !agent.dead) {
          this._reseedMandatoryDeliverySlots(agent.id);
        }
        // P3 creation hook: a task delegated to a not-yet-existing name sits
        // verbatim-keyed (normalizeTaskAgentKey cannot invent the id). The
        // moment the row appears the key becomes resolvable — re-resolve those
        // tasks now, so no task sits verbatim-keyed past resolvability and
        // death cleanup (which matches by id) cannot miss it. One name, one
        // write path, inside the same transaction: the row and the re-keying
        // commit together. The normalize guard keeps it self-consistent: only
        // keys that now resolve to this row move.
        if (!before && agent.friendly_name && !String(agent.friendly_name).startsWith('fleet:')) {
          if (this.normalizeTaskAgentKey(agent.friendly_name) === agent.id) {
            this.db.prepare('UPDATE tasks SET agent = ? WHERE agent = ?').run(agent.id, agent.friendly_name);
          }
        }
      })();
      this._bustAgentsCache();
      this._syncAgentRegistry(agent.id);
      if (insertedEvent) this._notifyEvent(insertedEvent);
    } catch (e) {
      if (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.message?.includes('UNIQUE constraint failed')) {
        throw new Error(`Name "${agent.friendly_name}" is already taken by another live agent`);
      }
      throw e;
    }
  }

  _normalizeCompleteLabels(labels) {
    if (!Array.isArray(labels)) throw new TypeError('complete labels must be a list');
    const normalized = [];
    const seen = new Set();
    for (const raw of labels) {
      if (typeof raw !== 'string' || !raw) throw new TypeError('labels must be non-empty strings');
      if (seen.has(raw)) continue;
      seen.add(raw);
      normalized.push(raw);
    }
    return normalized;
  }

  _singletonLabelHolders(label, excludeId = null) {
    return this.db.prepare(`
      SELECT a.id, a.friendly_name
      FROM agents a, json_each(CASE WHEN json_valid(a.labels) THEN a.labels ELSE '[]' END) member
      WHERE a.dead = 0 AND a.id != ? AND member.value = ?
      ORDER BY a.last_seen DESC, a.id
    `).all(excludeId || '', label);
  }

  _singletonLabelHolder(label, excludeId = null) {
    return this._singletonLabelHolders(label, excludeId)[0] || null;
  }

  _assertSingletonLabelsAvailable(labels, excludeId = null) {
    for (const label of labels) {
      const definition = this.getLabelDefinition(label);
      if (!definition?.singleton) continue;
      const holder = this._singletonLabelHolder(label, excludeId);
      if (holder) {
        throw new Error(`Label rejected: singleton label "${label}" is held by ${holder.friendly_name || holder.id} (${holder.id}). Remove it there before applying it here.`);
      }
    }
  }

  assignSingletonSeat({ label, agentId, actorId = null, transfer = false, batchPolicy = 'batch(default)' }) {
    const target = this._getAgent.get(agentId);
    if (!target || target.dead) throw new Error(`Cannot assign "${label}": target agent ${agentId} is not living.`);
    const emitted = [];
    const changedAgents = new Set();
    const previousHolders = [];
    let renamed = null;
    let subscriptions = null;
    const now = new Date().toISOString();

    this.db.transaction(() => {
      const existingDefinition = this.getLabelDefinition(label);
      if (existingDefinition && !existingDefinition.singleton) {
        if (!transfer) throw new Error(`Label "${label}" is already defined as non-singleton.`);
        this.db.prepare(`
          UPDATE label_definitions
          SET singleton = 1, singleton_set_at = ?, singleton_set_by = ?
          WHERE label = ? AND singleton = 0
        `).run(now, actorId, label);
      }
      const holders = this._singletonLabelHolders(label, agentId);
      if (holders.length && !transfer) {
        const holder = holders[0];
        throw new Error(`Singleton label "${label}" is held by ${holder.friendly_name || holder.id} (${holder.id}). Use "Todd transfer ${label} to ${target.friendly_name || target.id}" to move it explicitly.`);
      }

      const nameHolder = this.db.prepare(
        'SELECT id, friendly_name FROM agents WHERE dead = 0 AND friendly_name = ? LIMIT 1',
      ).get(label);
      if (nameHolder) {
        const newName = this.allocateFreshFriendlyName(`${label}-agent`, { excludeId: nameHolder.id });
        this.db.prepare('UPDATE agents SET friendly_name = ? WHERE id = ?').run(newName, nameHolder.id);
        const metadata = { subtype: 'rename', reason: 'reserve-singleton-label', oldName: label, newName };
        const result = this._insertEvent.run(
          'lifecycle', now, actorId, `rename: ${label} -> ${newName}`, JSON.stringify(metadata), null, nameHolder.id,
        );
        emitted.push({
          id: Number(result.lastInsertRowid), type: 'lifecycle', timestamp: now,
          from_id: actorId, recipients: [], text: `rename: ${label} -> ${newName}`,
          metadata, task_id: null, agent_id: nameHolder.id, read: false,
        });
        changedAgents.add(nameHolder.id);
        renamed = { agent: nameHolder.id, from: label, to: newName };
      }

      if (!existingDefinition) {
        this.db.prepare(`
          INSERT INTO label_definitions (label, singleton, created_at, created_by)
          VALUES (?, 1, ?, ?)
        `).run(label, now, actorId);
      }

      for (const holder of holders) {
        previousHolders.push({ id: holder.id, name: holder.friendly_name || holder.id });
        const outgoing = this._currentLabelStateFromEvents(holder.id);
        if (!outgoing) throw new Error(`agent ${holder.id} has no canonical label event; run the label-history migration`);
        const next = outgoing.filter(item => item !== label);
        this.db.prepare('UPDATE agents SET labels = ? WHERE id = ?').run(JSON.stringify(next), holder.id);
        const event = this._insertLabelStateEvent({
          type: 'label', agentId: holder.id, actorId: actorId || agentId,
          labels: next, operation: 'remove', timestamp: now,
        });
        this._rebuildLabelHistoryForAgent(holder.id);
        emitted.push(event);
        changedAgents.add(holder.id);
        const outgoingGroup = this.ensureSubscription({
          owner: holder.id, query: DEFAULT_SUBSCRIPTION_QUERY,
          notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY, createdBy: actorId || agentId, mandatory: true,
        });
        this.setSubscriptionPolicy(outgoingGroup.subscription_id, DEFAULT_SUBSCRIPTION_POLICY);
      }

      const current = this._currentLabelStateFromEvents(agentId);
      if (!current) throw new Error(`agent ${agentId} has no canonical label event; run the label-history migration`);
      if (!current.includes(label)) {
        const next = [...current, label];
        this.db.prepare('UPDATE agents SET labels = ? WHERE id = ?').run(JSON.stringify(next), agentId);
        const event = this._insertLabelStateEvent({
          type: 'label', agentId, actorId: actorId || agentId,
          labels: next, operation: 'add', timestamp: now,
        });
        this._rebuildLabelHistoryForAgent(agentId);
        emitted.push(event);
        changedAgents.add(agentId);
      }

      const direct = this.ensureSubscription({
        owner: agentId, query: 'to:me', notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY,
        createdBy: actorId || agentId, mandatory: true,
      });
      const group = this.ensureSubscription({
        owner: agentId, query: DEFAULT_SUBSCRIPTION_QUERY, notificationPolicy: batchPolicy,
        createdBy: actorId || agentId, mandatory: true,
      });
      this.setSubscriptionPolicy(direct.subscription_id, DEFAULT_SUBSCRIPTION_POLICY);
      this.setSubscriptionPolicy(group.subscription_id, batchPolicy);
      subscriptions = {
        direct: this.getSubscription(direct.subscription_id),
        labels: this.getSubscription(group.subscription_id),
      };
    })();

    this._bustAgentsCache();
    this._bustSubscriptionTapCache();
    for (const id of changedAgents) this._syncAgentRegistry(id);
    for (const event of emitted) this._notifyEvent(event);
    const assigned = this._getAgent.get(agentId);
    return {
      label,
      agent: agentId,
      holder: assigned?.friendly_name || agentId,
      previous_holder: previousHolders[0] || null,
      previous_holders: previousHolders,
      renamed,
      subscriptions,
    };
  }

  _insertLabelStateEvent({ type, agentId, actorId, labels, operation, timestamp }) {
    const metadata = { label_state: { labels, operation } };
    const result = this._insertEvent.run(
      type,
      timestamp,
      actorId || null,
      operation === 'register' ? 'initial labels' : `labels ${operation}`,
      JSON.stringify(metadata),
      null,
      agentId,
    );
    return {
      id: Number(result.lastInsertRowid),
      type,
      timestamp,
      from_id: actorId || null,
      recipients: [],
      text: operation === 'register' ? 'initial labels' : `labels ${operation}`,
      metadata,
      task_id: null,
      agent_id: agentId,
      read: false,
    };
  }

  /**
   * Record a task transition, SYNCHRONOUSLY, for writing inside the same
   * transaction as the task row itself.
   *
   * The DDL above calls `tasks` a "cache, rebuilt from events". Nothing rebuilds
   * it -- `tasks` is the record -- and `upsertTask` writes the row and no event.
   * So the transitions that do not go through the delegate/report paths left no
   * trace at all: an agent's death retiring its open tasks
   * (`retireTasksForGoneAgent`, with a reason), a retract after delivery, and an
   * owner change on successor handoff (`transferTasks`). A task blocked for six
   * hours and then closed was indistinguishable from one closed immediately, and
   * "who closed this and why" was unanswerable.
   *
   * Synchronous on purpose, and modelled on `_insertLabelStateEvent` above --
   * `share()`/`_insertEventRecord` is async because the events INSERT goes
   * through the store worker, and these callers are sync code inside
   * `db.transaction()`. Emitting afterwards instead is what `task-lifecycle.mjs`
   * already does, and that convention is exactly how these gaps opened: the row
   * lands, the event is a separate hopeful call. Inside the transaction the two
   * commit together or not at all.
   *
   * `type` is the existing `task_update`. No new event type, no new table, and
   * deliberately NOT added to CHAT_HISTORY_EVENT_TYPES -- task history belongs in
   * search (where `task_update` already is), not pushed into chat panels.
   */
  _insertTaskStateEvent({ taskId, agentId, actorId = null, status, reason = null, detail = null, timestamp }) {
    const metadata = {
      status,
      ...(reason ? { reason } : {}),
      ...(detail ? detail : {}),
    };
    const text = reason ? `status → ${status}: ${reason}` : `status → ${status}`;
    const result = this._insertEvent.run(
      'task_update',
      timestamp,
      actorId,
      text,
      JSON.stringify(metadata),
      taskId || null,
      agentId || null,
    );
    return {
      id: Number(result.lastInsertRowid),
      type: 'task_update',
      timestamp,
      from_id: actorId,
      recipients: [],
      text,
      metadata,
      task_id: taskId || null,
      agent_id: agentId || null,
      read: false,
    };
  }

  _currentLabelStateFromEvents(agentId) {
    const row = this.db.prepare(`
      SELECT json_extract(metadata, '$.label_state.labels') AS labels
      FROM events
      WHERE agent_id = ?
        AND json_type(metadata, '$.label_state.labels') = 'array'
      ORDER BY timestamp DESC, id DESC
      LIMIT 1
    `).get(agentId);
    return row ? this._normalizeCompleteLabels(JSON.parse(row.labels)) : null;
  }

  _notifyEvent(inserted) {
    const broadcastEvent = {
      ...inserted,
      _filter_agents: this._filterAgentsCurrent([
        inserted.from_id,
        ...(inserted.recipients || []),
        inserted.agent_id,
      ]),
    };
    for (const fn of this._listeners) {
      try { fn(broadcastEvent); } catch (error) {
        // The database commit is authoritative; one observer cannot undo it or block other observers.
        console.error('[fleet-store] label event listener threw:', error?.message || error);
      }
    }
  }

  _rebuildLabelHistoryForAgent(agentId) {
    const rows = this.db.prepare(`
      SELECT id, timestamp, json_extract(metadata, '$.label_state.labels') AS labels
      FROM events
      WHERE agent_id = ?
        AND json_type(metadata, '$.label_state.labels') = 'array'
      ORDER BY timestamp ASC, id ASC
    `).all(agentId);
    this.db.prepare('DELETE FROM label_history WHERE fleet_id = ?').run(agentId);
    const insert = this.db.prepare(`
      INSERT INTO label_history (fleet_id, labels, from_ts, to_ts)
      VALUES (?, ?, ?, ?)
    `);
    for (let i = 0; i < rows.length; i++) {
      insert.run(agentId, rows[i].labels, rows[i].timestamp, rows[i + 1]?.timestamp || null);
    }
    if (rows.length) {
      this.db.prepare('UPDATE agents SET labels = ? WHERE id = ?')
        .run(rows[rows.length - 1].labels, agentId);
    }
  }

  rebuildLabelHistoryFromEvents() {
    const result = this.db.transaction(() => {
      this.db.prepare('DELETE FROM label_history').run();
      const agents = this.db.prepare(`
        SELECT DISTINCT agent_id
        FROM events
        WHERE agent_id IS NOT NULL
          AND json_type(metadata, '$.label_state.labels') = 'array'
      `).all();
      for (const { agent_id } of agents) this._rebuildLabelHistoryForAgent(agent_id);
      return { agents: agents.length };
    })();
    this._bustAgentsCache();
    this._reloadAgentRegistry();
    return result;
  }

  migrateExistingAgentLabelsToEvents() {
    const inserted = [];
    this.db.transaction(() => {
      const agents = this.db.prepare(`
        SELECT id, COALESCE(labels, '[]') AS labels,
               COALESCE(registered_at, last_seen, '1970-01-01T00:00:00.000Z') AS timestamp
        FROM agents
        WHERE NOT EXISTS (
          SELECT 1 FROM events e
          WHERE e.agent_id = agents.id
            AND json_type(e.metadata, '$.label_state.labels') = 'array'
        )
        ORDER BY id
      `).all();
      for (const agent of agents) {
        const labels = this._normalizeCompleteLabels(JSON.parse(agent.labels));
        inserted.push(this._insertLabelStateEvent({
          type: 'register',
          agentId: agent.id,
          actorId: agent.id,
          labels,
          operation: 'migration',
          timestamp: agent.timestamp,
        }));
      }
      this.rebuildLabelHistoryFromEvents();
    })();
    for (const event of inserted) this._notifyEvent(event);
    return { events: inserted.length };
  }

  // ---- Label definitions: is this label a singleton? ----

  getLabelDefinition(label) {
    if (!label || typeof label !== 'string') return null;
    return this.db.prepare(
      'SELECT label, singleton, created_at, created_by, singleton_set_at, singleton_set_by FROM label_definitions WHERE label = ?'
    ).get(label) || null;
  }

  listSingletonLabels() {
    return this.db.prepare('SELECT label FROM label_definitions WHERE singleton = 1 ORDER BY label')
      .all().map(row => row.label);
  }

  // Living agents currently holding `label`. The gate needs this and so does
  // anyone about to promote a label to singleton, which is why it is one query
  // rather than two readings of the labels column.
  livingHoldersOfLabel(label, { excludeId = null } = {}) {
    if (!label || typeof label !== 'string') return [];
    return this.db.prepare(`
      SELECT id FROM agents
      WHERE dead = 0 AND id != ?
        AND EXISTS (SELECT 1 FROM json_each(COALESCE(agents.labels, '[]')) WHERE value = ?)
      ORDER BY id
    `).all(excludeId || '', label).map(row => row.id);
  }

  // Declare a label. Singleton-ness is a creation-time property, so this
  // refuses to re-declare an existing label the other way: the label already
  // means something to everyone holding it, and quietly changing what it means
  // is not a labeling operation. The explicit route is setLabelSingleton, which
  // is what the on-call migration uses.
  defineLabel(label, { singleton = false, actorId = null } = {}) {
    if (!label || typeof label !== 'string') throw new TypeError('label must be a non-empty string');
    const want = singleton ? 1 : 0;
    const existing = this.getLabelDefinition(label);
    if (existing) {
      if (existing.singleton !== want) {
        throw new Error(
          `"${label}" already exists as a ${existing.singleton ? 'singleton' : 'non-singleton'} label. ` +
          'Singleton-ness is set when a label is created; changing it is a migration, not a labeling operation.'
        );
      }
      return existing;
    }
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO label_definitions (label, singleton, created_at, created_by, singleton_set_at, singleton_set_by)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(label, want, now, actorId, want ? now : null, want ? actorId : null);
    return this.getLabelDefinition(label);
  }

  // The migration verb. Reports who holds the label rather than stripping
  // anyone: nothing in this app deletes, and which holder should keep a label
  // being promoted is not a question this can answer.
  setLabelSingleton(label, singleton, { actorId = null } = {}) {
    if (!label || typeof label !== 'string') throw new TypeError('label must be a non-empty string');
    const want = singleton ? 1 : 0;
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO label_definitions (label, singleton, created_at, created_by, singleton_set_at, singleton_set_by)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(label) DO UPDATE SET
        singleton = excluded.singleton,
        singleton_set_at = excluded.singleton_set_at,
        singleton_set_by = excluded.singleton_set_by
    `).run(label, want, now, actorId, now, actorId);
    return { ...this.getLabelDefinition(label), holders: this.livingHoldersOfLabel(label) };
  }

  // Every label an agent applies gets a definition, so the table answers "is
  // this a singleton" for a label anyone has ever used rather than only for the
  // ones somebody remembered to declare. Absent an explicit request the answer
  // is no — a label is an ordinary group tag unless it was created as a
  // singleton.
  _ensureLabelDefinitions(labels, { singleton = null, actorId = null } = {}) {
    for (const label of labels) {
      if (singleton === null && this.getLabelDefinition(label)) continue;
      this.defineLabel(label, { singleton: singleton === true, actorId });
    }
  }

  mutateAgentLabels(id, operation, value, { actorId = null, timestamp = null, singleton = null } = {}) {
    if (!['add', 'remove', 'replace'].includes(operation)) throw new Error('label operation must be add, remove, or replace');
    // `me` and `my_labels` are routing words the matcher resolves against the
    // subscriber, not stored tags: a stored copy makes `to:my_labels`
    // addressed as a literal match a holder it was never addressed to (probe
    // 2026-09-23). Refused the way any reserved routing word is.
    if (operation !== 'remove') {
      const incoming = Array.isArray(value) ? value : [value];
      const reserved = incoming.filter(v => v === 'me' || v === 'my_labels');
      if (reserved.length) {
        throw new Error(`Label rejected: ${reserved.map(name => `"${name}" is a reserved routing word (${PSEUDO_LABELS.join(', ')}, me, my_labels).`).join(' ')}`);
      }
    }
    if (singleton != null && operation === 'remove') throw new Error('singleton is a property of a label being applied; it has no meaning for remove');
    const incoming = operation === 'replace'
      ? this._normalizeCompleteLabels(value)
      : this._normalizeCompleteLabels(Array.isArray(value) ? value : [value]);
    let inserted;
    let labels;
    this.db.transaction(() => {
      const row = this._getAgent.get(id);
      if (!row) throw new Error('agent not found');
      const current = this._currentLabelStateFromEvents(id);
      if (!current) throw new Error(`agent ${id} has no canonical label event; run the label-history migration`);
      if (operation === 'add') labels = [...current, ...incoming.filter(label => !current.includes(label))];
      else if (operation === 'remove') labels = current.filter(label => !incoming.includes(label));
      else labels = incoming;
      // Declare before the gate, inside the same transaction: an add that
      // creates a singleton label and then loses the collision check must not
      // leave the definition behind.
      if (operation !== 'remove') {
        this._ensureLabelDefinitions(incoming, { singleton, actorId: actorId || id });
      }
      const collisions = this.checkNameAvailable(labels, { excludeId: id, asFriendlyName: false });
      if (labels.includes(id)) collisions.push({ name: id, kind: 'self_id', agent_id: id });
      if (collisions.length) throw new Error(this.labelCollisionMessage(collisions));
      this.db.prepare('UPDATE agents SET labels = ? WHERE id = ?').run(JSON.stringify(labels), id);
      inserted = this._insertLabelStateEvent({
        type: 'label',
        agentId: id,
        actorId: actorId || id,
        labels,
        operation,
        timestamp: timestamp || new Date().toISOString(),
      });
      this._rebuildLabelHistoryForAgent(id);
      labels = JSON.parse(this._getAgent.get(id).labels || '[]');
    })();
    this._bustAgentsCache();
    this._syncAgentRegistry(id);
    this._notifyEvent(inserted);
    return { agent: id, labels, eventId: inserted.id };
  }

  // Agents associated with a particular daemon registry identity. Used by the
  // server when sending a `daemon-welcome` message and when routing RPCs.
  getAgentsByDaemon(machineId, envName) {
    if (!machineId || !envName) return [];
    return this.getAgentsByDaemonKey(`${machineId}:${envName}`);
  }

  // Every row, live or dead, that recorded joining from this cloud session.
  getAgentsByCloudSession(session) {
    if (!session) return [];
    return this._getAgentsByCloudSession.all({ session: String(session) })
      .map(r => this.projectAgentDaemonRoute(this._hydrateAgent(r)));
  }

  getAgentsByDaemonKey(daemonKey) {
    if (!daemonKey) return [];
    return this._getAgentsByDaemonKey.all({ daemonKey })
      .map(r => this.projectAgentDaemonRoute(this._hydrateAgent(r)));
  }

  projectAgentDaemonRoute(agent) {
    if (!agent?.id) return agent;
    const route = this.getAgentDaemonRoute(agent.id);
    if (!route) return withoutProtectedAgentFields(agent);
    // The route IS the daemon key. It used to be split into `machine_id` and
    // `env_name` here as well, and four of the seven readers called
    // `daemonAddress()` to put it straight back together. The three columns
    // those names came from were dropped from `agents` on 2026-07-28
    // (79f00d736), so the split was reconstructing a shape nothing stored.
    return {
      ...agent,
      route_present: true,
      route_daemon_key: route.daemon_key,
    };
  }

  getAgent(id) {
    const row = this._getAgent.get(id);
    return row ? this.projectAgentDaemonRoute(this._hydrateAgent(row)) : null;
  }

  // P1 mint linkage: the shell row whose daemon reported this mint. Mint ids
  // are daemon-allocated uuids, so at most one row carries each.
  findAgentByDaemonMintId(mintId) {
    if (!mintId) return null;
    const row = this.db.prepare(
      `SELECT id FROM agents WHERE json_extract(metadata, '$.daemon_mint_id') = ? LIMIT 1`
    ).get(String(mintId));
    return row?.id || null;
  }

  // ---- Name provenance ----

  // Everything needed to name a set of agents at arbitrary instants, in two
  // queries regardless of how many rows are being named.
  //
  // This replaces a per-(id, ts) `nameAt` lookup. Its only caller was
  // `stampNames` in unified-server.mjs, which ran SIX store calls per row —
  // three `nameAt` and three `getAgent` — over a page capped at 5,000 rows.
  // That is up to 30,000 point queries to render one events reply, and it was
  // the largest single fan-out in the server. A page mentions a few dozen
  // distinct agents at most, so the work was never proportional to the answer.
  //
  // The `getAgent` half was worse than a query: it hydrated the whole agent —
  // JSON.parse of metadata and labels, plus runtime-status and
  // seat projection — to read one column off the row. `_hydrateAgent` is the
  // top frame in six of the stalls in the live lag profiler.
  //
  // Returns a Map from fleet id to { spans, current }. `spans` is oldest-first,
  // which is the order resolveNameAt walks.
  nameSpansFor(ids) {
    const unique = [...new Set((ids || []).filter(Boolean))];
    const out = new Map();
    if (!unique.length) return out;
    for (const id of unique) out.set(id, { spans: [], current: null });

    // Chunked because a parameter list is bounded (SQLITE_MAX_VARIABLE_NUMBER
    // is 999 on older builds). A page's distinct agents fit in one chunk in
    // practice; the loop is so a caller passing a large id set cannot fail.
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const holes = chunk.map(() => '?').join(',');
      const spans = this.db.prepare(`
        SELECT fleet_id, friendly_name, from_ts, to_ts FROM name_history
        WHERE fleet_id IN (${holes})
        ORDER BY fleet_id, from_ts ASC, id ASC
      `).all(...chunk);
      for (const span of spans) out.get(span.fleet_id)?.spans.push(span);

      const current = this.db.prepare(
        `SELECT id, friendly_name FROM agents WHERE id IN (${holes})`,
      ).all(...chunk);
      for (const row of current) {
        const entry = out.get(row.id);
        if (entry) entry.current = row.friendly_name;
      }
    }
    return out;
  }

  // One-time seed so existing agents (registered before the triggers existed)
  // resolve correctly. The exact current friendly_name is copied verbatim.
  // Pre-history events (before from_ts) fall back to the earliest known name.
  // One-shot: give the agents that already exist the default subscription that
  // mint now writes, so the change does not silence a live fleet on deploy.
  //
  // ONCE, and the bookkeeping row is the whole point. Delivery used to come from
  // a floor computed in code, so no live agent has ever held a default row;
  // without this they would all go quiet until their next wake. But a sweep that
  // ran every start could not distinguish an agent that never had the default
  // from one that deliberately unsubscribed, and would silently restore it —
  // which is the floor again, wearing a migration's clothes. Recording that it
  // ran is what keeps this a migration.

  // chat-plan must read marked rows without scanning every historical chat on
  // the worker that also processes daemon ACKs. Keep the existing LIKE
  // prefilter and cover the plan's projection in timestamp order. DESC keeps
  // the existing type/timestamp index's reverse-scan order for timestamp ties.
  _indexChatMarkedEvents() {
    const name = 'chat-marked-events-index-v1';
    if (this.db.prepare('SELECT 1 FROM store_migrations WHERE name = ?').get(name)) return;
    const startedAt = Date.now();
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_events_chat_marks ON events(timestamp DESC, id, metadata)
      WHERE type = 'chat' AND metadata LIKE '%"chat_marks"%'`);
    this.db.prepare('INSERT INTO store_migrations (name, ran_at) VALUES (?, ?)').run(name, new Date().toISOString());
    console.log(`[fleet-store] ${name}: built in ${Date.now() - startedAt}ms`);
  }

  _backfillDefaultSubscriptions() {
    const NAME = 'default-subscriptions-v1';
    if (this.db.prepare('SELECT 1 FROM store_migrations WHERE name = ?').get(NAME)) return;
    let seeded = 0;
    this.db.transaction(() => {
      for (const row of this.db.prepare('SELECT id FROM agents WHERE dead = 0').all()) {
        if (this.ensureSubscription({ owner: row.id, query: DEFAULT_SUBSCRIPTION_QUERY, notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY, mandatory: true })) seeded++;
      }
      this.db.prepare('INSERT INTO store_migrations (name, ran_at) VALUES (?, ?)').run(NAME, new Date().toISOString());
    })();
    console.log(`[fleet-store] ${NAME}: ${seeded} agent(s) given the default subscription`);
  }

  // `metadata.model` is supposed to record, by alias, the model an agent
  // ACTUALLY ran under -- not the one the caller requested, which is usually
  // nothing. Skip: "we are not supposed to record the requested model, ie
  // nothing for default ... we are supposed to record (by alias) the one used
  // ... this field is not supposed to be blank".
  //
  // It has been blank on most rows for months, and the panel hid that by
  // printing `sonnet` for any blank -- an inference that was meant to BE this
  // migration and became a permanent display rule instead. Measured on the live
  // store before this ran: 2,499 of 4,518 live agents had no model, including
  // 752 minted after the daemon default changed, so it was still accumulating.
  //
  // A guess, and deliberately so -- Skip: "it doesnt really matter much so if
  // we dont have the record just like, make something up". It is his guess
  // rather than mine, by HARNESS and era: "since i literally never use sonnet
  // and mint must record harness prob it should be opus for claude, gpt55 for
  // codex, and deepseek for goose before the muse erra, at which point claude
  // empties can be muse". A human gets `human`, which is his answer and not a
  // guess at all.
  //
  // `sonnet` is never written. It was the daemon default before 2026-08-23 and
  // is the literal the panel used to print, but he does not use it, so filling
  // rows with it would manufacture exactly the fiction he complained about.
  //
  // Current catalog aliases, on his instruction -- "current names plz. i do not
  // write dash or dots" -- so the codex column is `gpt` rather than the era's
  // `gpt-5.5`, which 217 existing rows still record and which stays on them
  // because a recorded model is never overwritten. `deepseek` is a claude-kind
  // alias in today's catalog rather than a goose one; it is his mapping and it
  // is a current name, so it stands.
  //
  // In the store rather than behind an endpoint, per his ruling: "the app
  // shouldnt have endpoints used for migrations use the db people". New rows
  // get their model at mint -- the daemon's mint reply carries the resolved
  // alias -- so no fill path over a socket remains; the `agent-model` handler
  // and its one-shot script are deleted in this same change.
  _backfillAgentModels() {
    const NAME = 'agent-model-backfill-v1';
    if (this.db.prepare('SELECT 1 FROM store_migrations WHERE name = ?').get(NAME)) return;
    // The day the daemon default moved off sonnet, in response to "I NEVER
    // FUCKING WANT TO WORK WITH SONNET AGENTS".
    const DEFAULT_CHANGED_AT = '2026-08-23';
    // Before the muse era, by harness. After it, a claude blank means muse;
    // nothing he said moves codex or goose, so they keep theirs.
    const BEFORE_MUSE = { claude: 'opus', codex: 'gpt', goose: 'deepseek' };
    const AFTER_MUSE = { claude: 'muse', codex: 'gpt', goose: 'deepseek' };
    let filled = 0;
    this.db.transaction(() => {
      const rows = this.db.prepare(`
        SELECT id, human, registered_at,
               json_extract(metadata, '$.kind') AS kind
        FROM agents
        WHERE json_extract(metadata, '$.model') IS NULL
      `).all();
      const set = this.db.prepare(`
        UPDATE agents
        SET metadata = json_set(COALESCE(metadata, '{}'), '$.model', @model)
        WHERE id = @id
      `);
      for (const row of rows) {
        const beforeMuse = String(row.registered_at || '') < DEFAULT_CHANGED_AT;
        const table = beforeMuse ? BEFORE_MUSE : AFTER_MUSE;
        // No recorded harness is itself a pre-harness row, so it takes the
        // claude column -- the harness everything ran under before the others
        // existed -- rather than a fourth guess.
        const model = row.human ? 'human' : (table[row.kind] || table.claude);
        set.run({ id: row.id, model });
        filled++;
      }
      this.db.prepare('INSERT INTO store_migrations (name, ran_at) VALUES (?, ?)').run(NAME, new Date().toISOString());
    })();
    if (filled) console.log(`[fleet-store] ${NAME}: ${filled} agent(s) given a recorded model`);
  }

  // v1 ran before the servers wrote subscriptions at mint, so every agent
  // created between the two has never held the default and, with the floor
  // gone, receives nothing at all. Same one-shot rule as v1.
  // v3, 2026-08-01 21:20Z. Every agent minted today came up with zero
  // subscriptions and, with no floor in this build, heard nothing at all —
  // Skip could not reach the agents he had just created. v2 ran at 13:24Z and
  // is keyed, so nothing covered anyone minted after it.
  _backfillDefaultSubscriptionsV3() {
    const NAME = 'default-subscriptions-v3';
    if (this.db.prepare('SELECT 1 FROM store_migrations WHERE name = ?').get(NAME)) return;
    let seeded = 0;
    this.db.transaction(() => {
      for (const row of this.db.prepare('SELECT id FROM agents').all()) {
        if (this.ensureSubscription({ owner: row.id, query: DEFAULT_SUBSCRIPTION_QUERY, notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY, mandatory: true })) seeded++;
      }
      this.db.prepare('INSERT INTO store_migrations (name, ran_at) VALUES (?, ?)').run(NAME, new Date().toISOString());
    })();
    console.log(`[fleet-store] ${NAME}: ${seeded} agent(s) given the default subscription`);
  }

  // The second slot, for every agent that predates it.
  //
  // Mint now writes two — `to:me` for mail addressed to you, `to:my_labels` for
  // mail addressed to a set you are in — and everyone created before that holds
  // only the second. Leaving them there would mean new agents and old agents are
  // configured differently, which is the exact split that made today: one mint
  // path wrote subscriptions, the other did not, and the difference was invisible
  // until Skip could not reach half his fleet.
  //
  // It is tempting to skip this, because an old agent still gets its own mail —
  // its name is one of its labels, so `to:my_labels` catches a message addressed
  // to it. That reasoning is why the two slots exist at all: it is one fader for
  // two things. An old agent that turns its group traffic down would silence its
  // own mail with it, and would have no way to tell that is what it did.
  //
  // One-shot and recorded, like the others: a sweep that ran every start could
  // not tell an agent that never had the slot from one that deliberately dropped
  // it, and restoring it would be a floor wearing a migration's clothes.
  _backfillSelfSubscriptions() {
    const NAME = 'self-subscriptions-v1';
    if (this.db.prepare('SELECT 1 FROM store_migrations WHERE name = ?').get(NAME)) return;
    let seeded = 0;
    this.db.transaction(() => {
      for (const row of this.db.prepare('SELECT id FROM agents').all()) {
        if (this.ensureSubscription({ owner: row.id, query: 'to:me', notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY, mandatory: true })) seeded++;
      }
      this.db.prepare('INSERT INTO store_migrations (name, ran_at) VALUES (?, ?)').run(NAME, new Date().toISOString());
    })();
    console.log(`[fleet-store] ${NAME}: ${seeded} agent(s) given the self subscription`);
  }

  // The slots seeded before `mandatory` existed are marked here.
  //
  // The three backfills that created them are keyed one-shots and will not run
  // again, so without this the rows they wrote stay deletable while every row
  // written afterwards is protected — the same shape of split this whole night
  // was about, where two populations are configured differently and nothing says
  // so.
  //
  // Scoped to the two mint slots and to the `subscription` adapter, so a
  // hand-written subscription that happens to use the same query is untouched:
  // an agent chose that one and may drop it.
  _markMintSlotsMandatory() {
    const NAME = 'mandatory-mint-slots-v1';
    if (this.db.prepare('SELECT 1 FROM store_migrations WHERE name = ?').get(NAME)) return;
    let marked = 0;
    this.db.transaction(() => {
      marked = this.db.prepare(
        `UPDATE subscriptions SET mandatory = 1
          WHERE mandatory = 0 AND ended_at IS NULL AND adapter = 'subscription' AND query IN (?, ?)`,
      ).run('to:me', DEFAULT_SUBSCRIPTION_QUERY).changes;
      this.db.prepare('INSERT INTO store_migrations (name, ran_at) VALUES (?, ?)').run(NAME, new Date().toISOString());
    })();
    console.log(`[fleet-store] ${NAME}: ${marked} slot(s) marked mandatory`);
  }

  _backfillDefaultSubscriptionsV2() {
    const NAME = 'default-subscriptions-v2';
    if (this.db.prepare('SELECT 1 FROM store_migrations WHERE name = ?').get(NAME)) return;
    let seeded = 0;
    this.db.transaction(() => {
      for (const row of this.db.prepare('SELECT id FROM agents').all()) {
        if (this.ensureSubscription({ owner: row.id, query: DEFAULT_SUBSCRIPTION_QUERY, notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY, mandatory: true })) seeded++;
      }
      this.db.prepare('INSERT INTO store_migrations (name, ran_at) VALUES (?, ?)').run(NAME, new Date().toISOString());
    })();
    console.log(`[fleet-store] ${NAME}: ${seeded} agent(s) given the default subscription`);
  }

  _backfillNameHistory() {
    const has = this.db.prepare('SELECT 1 FROM name_history LIMIT 1').get();
    if (has) return;
    const insert = this.db.prepare(
      'INSERT INTO name_history (fleet_id, friendly_name, from_ts, to_ts) VALUES (?, ?, ?, ?)'
    );
    const seeded = new Set(); // fleet_ids that got at least one span
    let spans = 0;
    this.db.transaction(() => {
      // Reconcile every agent's open span against its CURRENT friendly_name.
      //    The agents table is the source of truth for the present name; the open
      //    span must match it. Three cases:
      //      (a) no open span        → seed current name from registered_at.
      //      (b) open span agrees    → nothing to do.
      //      (c) open span disagrees → the agent was renamed OUTSIDE the phase
      //          log (the /rename route or an admin sweep), so the phase-replay
      //          span is stale. Close it at last_seen (best estimate of when the
      //          new name took hold — a precise boundary needs the rename event,
      //          which a pre-trigger rename never recorded) and open the current
      //          name there. A dedicated seed script can refine the boundary.
      const closeOpen = this.db.prepare(
        'UPDATE name_history SET to_ts = ? WHERE fleet_id = ? AND to_ts IS NULL'
      );
      const named = this.db.prepare(
        'SELECT id, friendly_name, registered_at, last_seen FROM agents WHERE friendly_name IS NOT NULL'
      ).all();
      for (const a of named) {
        const open = this.db.prepare(
          'SELECT friendly_name FROM name_history WHERE fleet_id = ? AND to_ts IS NULL ORDER BY from_ts DESC LIMIT 1'
        ).get(a.id);
        if (open && open.friendly_name === a.friendly_name) continue; // (b)
        const boundary = a.last_seen || a.registered_at || new Date(0).toISOString();
        if (open) closeOpen.run(boundary, a.id);                      // (c) close stale
        const from = open ? boundary : (a.registered_at || new Date(0).toISOString());
        insert.run(a.id, a.friendly_name, from, null);               // (a)/(c) open current
        seeded.add(a.id);
        spans++;
      }
    })();
    if (spans > 0) console.log(`[fleet-store] name_history backfill: ${spans} spans across ${seeded.size} agents`);
  }

  recordRuntimeState(id, state, timestamp = null) {
    if (!id) throw new Error('runtime state requires agent id');
    assertRuntimeState(state, `durable runtime state for ${id}`);
    const agent = this._getAgent.get(id);
    if (!agent) return false;
    const storedKind = agent.human ? RUNTIME_KIND.HUMAN : RUNTIME_KIND.AI;
    if (state.kind !== storedKind) {
      throw new TypeError(`runtime kind ${state.kind} does not match ${id} kind ${storedKind}`);
    }
    // Dead is terminal: a daemon verdict arriving after an explicit death
    // (the sweep confirming a kill) records DEAD, never a lesser state.
    // Shells need no branch — nothing writes spans for them except explicit
    // death, which already passes DEAD.
    const durableStatus = state.kind === RUNTIME_KIND.HUMAN
      ? state.status
      : agent.dead
        ? RUNTIME_STATUS.DEAD
        : state.status;
    const at = timestamp || new Date().toISOString();
    const changed = this.db.transaction(() => {
      const open = this.db.prepare(`
        SELECT id, kind, status, from_ts
        FROM runtime_status_history
        WHERE fleet_id = ? AND to_ts IS NULL
        ORDER BY from_ts DESC, id DESC
        LIMIT 1
      `).get(id);
      if (open?.kind === state.kind && open?.status === durableStatus) return false;
      // The liveness authority already rejects stale observations. Keep the
      // durable boundary monotone as a second line of defence.
      if (open && at < open.from_ts) return false;
      if (open) {
        this.db.prepare(
          'UPDATE runtime_status_history SET to_ts = ? WHERE fleet_id = ? AND to_ts IS NULL'
        ).run(at, id);
      }
      this.db.prepare(`
        INSERT INTO runtime_status_history (fleet_id, kind, status, from_ts, to_ts)
        VALUES (?, ?, ?, ?, NULL)
      `).run(id, state.kind, durableStatus, at);
      return true;
    })();
    // A status change is a labelling event, so the label index has to hear about
    // it. `_aliveAgentByLabel` is built from `labelsForAgent`, which derives
    // `awake`/`hibernating`/`here`/`away` from runtime status — but the index only
    // refreshes when `_syncAgentRegistry` runs, and every other labelling path
    // calls it while this one did not. So chat resolution matched whoever had
    // been awake the last time their record was synced for some other reason,
    // which is why `awake & <name>` found nobody and roster found sixteen.
    if (changed) this._syncAgentRegistry(id);
    return changed;
  }

  refreshAgentLiveness(id, runtimeStatus = null) {
    if (runtimeStatus) this._runtimeStatusByAgent.set(id, runtimeStatus);
    else this._runtimeStatusByAgent.delete(id);
    this._syncAgentRegistry(id);
  }

  /**
   * The bounded temporal table for one instantiated filter.
   *
   * Returns only memberships for labels the filter actually references and
   * only intervals overlapping [from, to). Name and explicit-label intervals
   * are durable. Id is stable, bounded by registration. Runtime membership
   * comes from accepted human connection-count edges or AI liveness
   * transitions.
   */
  filterMembershipSpans(labels, { from = null, to = null, includeTo = false } = {}) {
    const wanted = [...new Set((labels || []).filter(Boolean).map(String))];
    if (!wanted.length) return [];
    const out = [];
    const upperOp = includeTo ? '<=' : '<';
    const overlap = (fromTs, toTs) =>
      (!to || fromTs < to || (includeTo && fromTs === to)) && (!from || !toTs || toTs > from);

    for (let i = 0; i < wanted.length; i += 400) {
      const chunk = wanted.slice(i, i + 400);
      const holes = chunk.map(() => '?').join(',');

      const names = this.db.prepare(`
        SELECT fleet_id, friendly_name AS label, from_ts, to_ts
        FROM name_history
        WHERE friendly_name IN (${holes})
          AND (? IS NULL OR from_ts ${upperOp} ?)
          AND (? IS NULL OR to_ts IS NULL OR to_ts > ?)
      `).all(...chunk, to, to, from, from);
      out.push(...names);

      const explicit = this.db.prepare(`
        SELECT h.fleet_id, j.value AS label, h.from_ts, h.to_ts
        FROM label_history h, json_each(h.labels) j
        WHERE j.value IN (${holes})
          AND (? IS NULL OR h.from_ts ${upperOp} ?)
          AND (? IS NULL OR h.to_ts IS NULL OR h.to_ts > ?)
      `).all(...chunk, to, to, from, from);
      out.push(...explicit);

      const runtime = this.db.prepare(`
        SELECT fleet_id, status AS label, from_ts, to_ts
        FROM runtime_status_history
        WHERE status IN (${holes})
          AND (? IS NULL OR from_ts ${upperOp} ?)
          AND (? IS NULL OR to_ts IS NULL OR to_ts > ?)
      `).all(...chunk, to, to, from, from);
      out.push(...runtime);

      const identities = this.db.prepare(`
        SELECT id AS fleet_id, id AS label,
               COALESCE(registered_at, '1970-01-01T00:00:00.000Z') AS from_ts,
               NULL AS to_ts
        FROM agents WHERE id IN (${holes})
      `).all(...chunk);
      out.push(...identities.filter(row => overlap(row.from_ts, row.to_ts)));

      const parentNames = this.db.prepare(`
        SELECT child.id AS fleet_id, history.friendly_name AS label,
               history.from_ts AS from_ts,
               history.to_ts AS to_ts
        FROM agents child
        JOIN name_history history ON history.fleet_id = child.parent_agent_id
        WHERE history.friendly_name IN (${holes})
      `).all(...chunk);
      out.push(...parentNames.filter(row => overlap(row.from_ts, row.to_ts)));

      const parentIds = this.db.prepare(`
        SELECT child.id AS fleet_id, child.parent_agent_id AS label,
               '1970-01-01T00:00:00.000Z' AS from_ts,
               NULL AS to_ts
        FROM agents child
        WHERE child.parent_agent_id IN (${holes})
      `).all(...chunk);
      out.push(...parentIds.filter(row => overlap(row.from_ts, row.to_ts)));

      for (const label of chunk) {
        const prefix = 'descendant-of:';
        if (!label.startsWith(prefix)) continue;
        const parentId = label.slice(prefix.length);
        if (!parentId) continue;
        const descendants = this.db.prepare(`
          WITH RECURSIVE subtree(id, registered_at) AS (
            SELECT id, registered_at FROM agents WHERE parent_agent_id = ?
            UNION
            SELECT child.id, child.registered_at
            FROM agents child JOIN subtree parent ON child.parent_agent_id = parent.id
          )
          SELECT id AS fleet_id, ? AS label,
                 COALESCE(registered_at, '1970-01-01T00:00:00.000Z') AS from_ts,
                 NULL AS to_ts
          FROM subtree
        `).all(parentId, label);
        out.push(...descendants.filter(row => overlap(row.from_ts, row.to_ts)));
      }
    }

    // `human` is an identity fact, separate from the human `here`/`away`
    // runtime state. It begins at intentional human registration.
    if (wanted.includes('human')) {
      const humans = this.db.prepare(`
        SELECT id AS fleet_id, 'human' AS label,
               COALESCE(registered_at, '1970-01-01T00:00:00.000Z') AS from_ts,
               NULL AS to_ts
        FROM agents WHERE human = 1
      `).all();
      out.push(...humans.filter(row => overlap(row.from_ts, row.to_ts)));
    }

    const seen = new Set();
    return out.filter(row => {
      const key = `${row.label}\0${row.fleet_id}\0${row.from_ts}\0${row.to_ts || ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  findAgent(query) {
    if (!query) return null;

    // A name is an opaque atom — resolved exact-match, never parsed. `chief:day`
    // is one whole friendly_name, not a lineage:phase lookup. "Phase" is a
    // Todd-owned naming convention the server never interprets.
    let row = this._getAgent.get(query);
    if (!row) {
      // Name lookup. A living name has exactly one holder — the partial unique
      // index idx_agents_live_name (friendly_name WHERE dead = 0) makes a second
      // one unrepresentable — so there is nothing to disambiguate and liveness
      // never enters the question. Falls back to any row (incl. dead) only when
      // no living agent holds the name, so reanimate-by-name still resolves
      // (Skip's spec G.22, scratch/registration-rules.md).
      row = this._getLiveAgentRowByFriendlyName.get(query) || this._getAgentByName.get(query);
    }
    return row ? this.projectAgentDaemonRoute(this._hydrateAgent(row)) : null;
  }

  findAgentStored(query) {
    if (!query) return null;
    let row = this._getAgent.get(query);
    if (!row) {
      row = this._getLiveAgentRowByFriendlyName.get(query) || this._getAgentByName.get(query);
    }
    return row ? this._hydrateAgent(row) : null;
  }

  getAllAgents() {
    return this._getAllAgents.all().map(row => this.projectAgentDaemonRoute(this._hydrateAgent(row)));
  }

  // Alive agents whose login never completed. Not part of the live roster — they are
  // not running — but they exist, they hold their friendly name, and "where is X" has
  // to be able to answer with them.
  getPendingShellAgents() {
    return this._getPendingShellAgents.all().map(row => this.projectAgentDaemonRoute(this._hydrateAgent(row)));
  }

  getAgentDisplayNames() {
    return this._getAgentDisplayNames.all().map(row => ({
      id: row.id,
      pretty_name: parsePrettyName(row.pretty_name),
      friendly_name: row.friendly_name,
      lineage_name: row.lineage_name,
    }));
  }

  getAgentSummary() {
    const totals = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN dead = 0 THEN 1 ELSE 0 END) AS live,
        SUM(CASE WHEN dead = 1 THEN 1 ELSE 0 END) AS dead
      FROM agents
    `).get() || {};
    const byMachine = {};
    for (const row of this.db.prepare(`
      SELECT COALESCE(
        CASE
          WHEN instr(r.daemon_key, ':') > 0 THEN substr(r.daemon_key, 1, instr(r.daemon_key, ':') - 1)
          ELSE r.daemon_key
        END,
        '(none)'
      ) AS machine_id, COUNT(*) AS count
      FROM agents a
      LEFT JOIN agent_daemon_routes r ON r.agent_id = a.id
      WHERE a.dead = 0
      GROUP BY machine_id
    `).all()) {
      byMachine[row.machine_id] = row.count;
    }
    return {
      total: totals.total || 0,
      live: totals.live || 0,
      dead: totals.dead || 0,
      byMachine,
      agents: [],
    };
  }

  // Plain { id: friendly_name } map for labeling subscription history. The hot
  // subscription path only needs display names, so this avoids pulling and
  // hydrating the full ~1300-row roster (the remaining `agents ORDER BY
  // last_seen` slow query). Cached 1s, busted by the same structural hook.
  // Returns the cached object directly — callers must not mutate it (spread
  // it first if they need to add keys).
  getAgentNameMap() {
    const TTL_MS = 1000;
    const now = Date.now();
    if (this._nameMapCache && (now - this._nameMapCacheTs) < TTL_MS) {
      return this._nameMapCache;
    }
    const map = {};
    for (const r of this._getAgentNames.all()) map[r.id] = r.friendly_name || r.id;
    this._nameMapCache = map;
    this._nameMapCacheTs = now;
    return map;
  }

  // Force the next getAgentNameMap() to rebuild. Agent roster membership/order is
  // maintained by _syncAgentRegistry(id) and _reloadAgentRegistry().
  _bustAgentsCache() {
    this._nameMapCacheTs = 0;
  }

  // Single gate for naming/labeling. Returns [] if all `names` are available.
  //
  // Rules (DNF chat routing treats friendly_names and labels equivalently):
  //   1. No name may equal a pseudo-label (here/away/awake/hibernating/dead/human)
  //      — would silently shadow the routing category.
  //   2. No name may equal another live agent's durable id or friendly_name — would fan out
  //      every message addressed to that name across both agents.
  //   3. If `asFriendlyName`, additionally: no name may equal another live
  //      agent's label — friendly_name=X with someone else's label=X has the
  //      same fan-out problem. (When setting labels, repetition across agents
  //      is allowed; group tags are intentional.)
  //   4. A label declared SINGLETON may not be applied while another live agent
  //      holds it. Repetition is what rule 3 permits for ordinary labels; a
  //      singleton label is the one that opted out of it, which is what makes a
  //      friendly name effectively a singleton label with display semantics.
  //
  // `excludeId` is the agent the names are being assigned to; it's exempt
  // from the friendly_name and label collision checks.
  checkNameAvailable(names, { excludeId = null, asFriendlyName = false } = {}) {
    const collisions = [];
    const rows = this.db.prepare(
      'SELECT id, friendly_name, labels FROM agents WHERE dead = 0 AND id != ?'
    ).all(excludeId || '');
    // Read once, and only when a label is actually being applied.
    let singletonLabelCache = null;
    const getSingletonLabels = () => {
      if (!singletonLabelCache) singletonLabelCache = new Set(this.listSingletonLabels());
      return singletonLabelCache;
    };
    const ids = new Set();
    const nameToId = new Map();
    const labelToIds = new Map();
    for (const r of rows) {
      ids.add(r.id);
      if (r.friendly_name) nameToId.set(r.friendly_name, r.id);
      if (r.labels) {
        let parsed;
        try { parsed = JSON.parse(r.labels); } catch { continue; }
        if (Array.isArray(parsed)) {
          for (const l of parsed) {
            if (!labelToIds.has(l)) labelToIds.set(l, []);
            labelToIds.get(l).push(r.id);
          }
        }
      }
    }
    for (const name of names) {
      if (!name || typeof name !== 'string') continue;
      // Friendly names and labels are ONE namespace; a friendly name is a label
      // with a unique living occupant. So "unavailable to you" has one gate and
      // one error shape, and this is another reason, not another path.
      //
      // The filter grammar's TOKEN is "a maximal run of characters that are not
      // whitespace or & | ! ( )" (shared/fleet-labels.mjs). A name carrying one
      // of those stores fine and is then unaddressable: roster, chat(to:),
      // thread and search tokenize it into pieces and return zero matches with
      // no error, while a panel filter still matches because it hands the leaf
      // straight to the evaluator — correct in the one place you would look,
      // silently broken everywhere else. Exactly the tokenizer's rule;
      // deliberately not a stricter charset.
      // Today this is the enforcement. When the namespace table lands it becomes
      // a PRE-CHECK whose job is the better error message, and a CHECK
      // constraint on the token column becomes the enforcement — do not then
      // delete this as duplicative, and do not harden the CHECK to match it.
      // The CHECK covers ASCII (space, tab, newline, carriage return) plus the
      // five operators; enumerating unicode whitespace in a GLOB class is ugly
      // enough that it would be mis-edited later, and an ugly constraint that
      // gets broken is worse than a plain one with a documented gap. The gap:
      // NBSP (U+00A0) and U+2028 store fine and are unaddressable, because the
      // tokenizer splits on JS /\s/ which matches them and GLOB does not.
      const badChar = /[\s&|!()]/.exec(name);
      if (badChar) {
        collisions.push({ name, kind: 'unaddressable', char: badChar[0] });
        continue;
      }
      if (PSEUDO_LABELS.includes(name) || name === 'me' || name === 'my_labels') {
        collisions.push({ name, kind: 'pseudo_label' });
        continue;
      }
      if (ids.has(name)) {
        collisions.push({ name, kind: 'agent_id', agent_id: name });
      }
      // This is the half the index cannot cover. idx_agents_live_name makes a
      // second living holder of a NAME unrepresentable, but a label is a string
      // inside the row's `labels` JSON array, not a row — so no index or CHECK
      // can see it (SQLite CHECK is row-local; a unique index needs the tokens
      // to be rows). Expressing this as a constraint means materialising the
      // namespace as its own table, one row per name and per label, with a
      // partial unique index over living name rows. Until then, label-against-
      // living-name is enforced here and only here. Do not add a second copy.
      const owner = nameToId.get(name);
      if (owner) {
        collisions.push({ name, kind: 'friendly_name', agent_id: owner });
      }
      if (asFriendlyName) {
        const labelHolders = labelToIds.get(name);
        if (labelHolders?.length) {
          for (const id of labelHolders) collisions.push({ name, kind: 'label', agent_id: id });
        }
      } else {
        // The singleton half of the same namespace rule. `asFriendlyName`
        // already rejects every label holder above, so this only has work to do
        // when a label is being applied. `rows` excludes `excludeId`, so
        // re-applying a singleton label you already hold is not a collision.
        const singletonLabels = getSingletonLabels();
        if (singletonLabels.has(name)) {
          const labelHolders = labelToIds.get(name);
          if (labelHolders?.length) {
            for (const id of labelHolders) collisions.push({ name, kind: 'singleton_label', agent_id: id });
          }
        }
      }
    }
    return collisions;
  }

  // One programmatic response, three distinguishable messages. The handling is
  // identical — same error, same shape — but the text names which case it is,
  // because the next action differs: hyphenate the string, pick a non-reserved
  // word, or go talk to the agent currently holding the name.
  labelCollisionMessage(collisions = []) {
    const describe = (c) => {
      switch (c.kind) {
        case 'unaddressable':
          return `"${c.name}" cannot be addressed by the filter grammar: ${
            /\s/.test(c.char) ? 'whitespace' : `"${c.char}"`
          } ends a token, so the label would store and then match nothing. Use - or _ instead.`;
        case 'pseudo_label':
          return `"${c.name}" is a reserved routing word (${PSEUDO_LABELS.join(', ')}).`;
        case 'friendly_name':
          return `"${c.name}" is the friendly name of a living agent (${c.agent_id}) — names and labels share one namespace, and a name frees up when its holder dies. To reach that agent, message it.`;
        case 'agent_id':
          return `"${c.name}" is an agent id.`;
        case 'self_id':
          return `"${c.name}" is this agent's own id.`;
        case 'label':
          return `"${c.name}" is already a label on agent ${c.agent_id}.`;
        case 'singleton_label':
          return `"${c.name}" is a singleton label and agent ${c.agent_id} holds it. If you really mean it, remove it from ${c.agent_id} first, then apply it here.`;
        default:
          return `"${c.name}" is unavailable.`;
      }
    };
    return `Label rejected: ${collisions.map(describe).join(' ')}`;
  }

  _friendlyNameUnavailableLower({ excludeId = null, asFriendlyName = false } = {}) {
    const unavailable = new Set(PSEUDO_LABELS.map(name => String(name).toLowerCase()));
    const rows = this.db.prepare(
      'SELECT id, friendly_name, labels FROM agents WHERE dead = 0 AND id != ?'
    ).all(excludeId || '');
    for (const r of rows) {
      if (r.id) unavailable.add(String(r.id).toLowerCase());
      if (r.friendly_name) unavailable.add(String(r.friendly_name).toLowerCase());
      if (asFriendlyName && r.labels) {
        let parsed;
        try { parsed = JSON.parse(r.labels); } catch { continue; }
        if (Array.isArray(parsed)) {
          for (const label of parsed) {
            if (label) unavailable.add(String(label).toLowerCase());
          }
        }
      }
    }
    return unavailable;
  }

  allocateFreshFriendlyName(requestedName, { excludeId = null } = {}) {
    if (!requestedName || typeof requestedName !== 'string') return null;
    const requested = requestedName.trim();
    if (!requested) return null;
    const lowerRequested = requested.toLowerCase();
    if (PSEUDO_LABELS.includes(lowerRequested)) {
      throw new Error(`Name "${requested}" unavailable: reserved routing label`);
    }

    const unavailable = this._friendlyNameUnavailableLower({ excludeId, asFriendlyName: true });
    if (!unavailable.has(lowerRequested)) return requested;

    // Collision rotation keeps the stem as a prefix: `-jr` first, then roman
    // numerals from `-iii` upward — `chief-pa` → `chief-pa-jr` →
    // `chief-pa-iii` → `chief-pa-iv` → … The name the caller asked for still
    // finds the agent it got, which the old first-letter-backward rule broke
    // (`chief-pa` → `bhief-pa` shares nothing searchable with the request).
    // The suffix is always lowercase; the stem keeps the caller's case.
    if (!unavailable.has(`${lowerRequested}-jr`)) return `${requested}-jr`;
    for (let n = 3; n <= 99; n++) {
      const candidate = `${requested}-${romanNumeralLower(n)}`;
      if (!unavailable.has(candidate.toLowerCase())) return candidate;
    }

    for (let i = 2; i < 10000; i++) {
      const candidate = `${requested}-${i}`;
      if (!unavailable.has(candidate.toLowerCase())) return candidate;
    }
    throw new Error(`No available friendly-name variant for "${requested}"`);
  }

  getAliveAgents() {
    this._ensureAgentRegistryLoaded();
    // Highest-frequency roster read (store-agents / agents panel /
    // broadcastState). Serve the maintained alive view instead of re-querying
    // and re-hydrating the full live set under churn.
    return this._aliveAgentRosterView?.list || [];
  }

  // Dead discovery (tail-11): every dead agent row, hydrated and projected
  // exactly like the alive reads. Called only by roster routes whose filter
  // can match a dead row — never on the live-roster path — so it queries
  // rather than maintaining a second registry view. Death is terminal, so no
  // churn argument applies; staleness within a request is impossible (one
  // query) and across requests is bounded by reanimate-then-relist, which
  // re-queries anyway.
  getDeadAgents() {
    return this._getDeadAgents.all().map(row => this.projectAgentDaemonRoute(this._hydrateAgent(row)));
  }

  // The three reads `/api/fleet-table` needs, in one crossing of the worker
  // boundary.
  //
  // The store runs on one thread handling one message at a time, so a caller's
  // cost is not its query but its turn in the queue. That route awaited
  // getAliveAgents, getPendingShellAgents and getAgentSummary in sequence, so
  // every roster read took three turns — and measured on the live server
  // (2026-09-19, 18,104 calls each over ~69 minutes) those three were 54,312 of
  // 391,703 calls through the worker, 13.9% of everything.
  //
  // The sharpest part is getAliveAgents: it returns the maintained in-memory
  // view and touches no SQL at all, yet carried the worst mean wait of any
  // method at 106ms. It was not slow; it was queued. Folding the three together
  // makes that read free again rather than making it faster.
  getFleetTableSnapshot() {
    return {
      roster: this.getAliveAgents(),
      pendingShells: this.getPendingShellAgents(),
      wholeFleet: this.getAgentSummary(),
    };
  }

  // Every model value recorded on an agent, once each. `model:` resolves NOW,
  // against the author's present model, so the server matches the selector
  // against these values and the compiled filter tests the author's row for
  // one of them -- a short list however many agents run each model.
  distinctAgentModels() {
    return this.db.prepare(
      "SELECT DISTINCT json_extract(metadata, '$.model') AS model FROM agents WHERE json_extract(metadata, '$.model') IS NOT NULL",
    ).all().map(row => row.model).filter(model => typeof model === 'string' && model);
  }

  // The agents whose present model is one of `models`, up to `limit + 1` of
  // them so the caller can tell a short list from a long one.
  agentIdsWithModels(models = [], limit = 50) {
    const values = [...new Set((models || []).filter(m => typeof m === 'string' && m))];
    if (!values.length) return [];
    return this.db.prepare(
      `SELECT id FROM agents WHERE json_extract(metadata, '$.model') IN (${values.map(() => '?').join(',')}) LIMIT ?`,
    ).all(...values, Number(limit) + 1).map(row => row.id);
  }

  // Agents whose current name contains `fragment`, case-insensitively, most
  // recently seen first. This answers `type:agent`, which asks which agents a
  // typed name finds; binding a name inside a filter (`from:`, `agent:`) stays
  // exact and historical in resolveAgentSpans.
  agentIdsByNameFragment(fragment, limit = 50) {
    const text = String(fragment || '').trim().toLowerCase();
    if (!text) return [];
    return this.db.prepare(`
      SELECT id FROM agents
        WHERE friendly_name IS NOT NULL AND instr(lower(friendly_name), ?) > 0
        ORDER BY coalesce(last_seen, registered_at, '') DESC, id
        LIMIT ?
    `).all(text, Math.max(1, Math.floor(Number(limit) || 50))).map(row => row.id);
  }

  getAgentsByIds(ids = []) {
    const unique = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!unique.length) return [];
    const placeholders = unique.map(() => '?').join(', ');
    // The same row shape getAgent returns, not a narrower one. In particular,
    // the daemon-route join is required for ownership validation and projection.
    const rows = this.db.prepare(`
      SELECT ${this._AGENT_SELECT} ${this._AGENT_JOIN}
      WHERE agents.id IN (${placeholders})
    `).all(...unique);
    return rows.map(row => this.projectAgentDaemonRoute(this._hydrateAgent(row)));
  }

  getLiveAgentsByFriendlyName(friendlyName) {
    if (!friendlyName) return [];
    return this._getLiveAgentsByFriendlyName.all(String(friendlyName)).map(row => this.projectAgentDaemonRoute(this._hydrateAgent(row)));
  }

  // The live human holding this name, or null. Deliberately NOT
  // getLiveAgentsByFriendlyName filtered by `human`: that one applies
  // projectAgentDaemonRoute, which rewrites route/display fields when an agent
  // has a daemon route, and the login path this serves writes the row straight
  // back through upsertAgent. Hydrated but unprojected is what that write
  // needs. At most one row can exist — idx_agents_live_name makes a second
  // live holder of a name unrepresentable.
  getLiveHumanByFriendlyName(friendlyName) {
    if (!friendlyName) return null;
    const row = this._getLiveHumanByFriendlyName.get(String(friendlyName));
    return row ? this._hydrateAgent(row) : null;
  }

  resolveHumanByToken(token) {
    const raw = String(token || '').trim();
    if (!raw) return null;
    if (raw.startsWith('fleet:')) {
      const row = this._getAgent.get(raw);
      return row && row.human && !row.dead ? this._hydrateAgent(row) : null;
    }
    const clean = raw.toLowerCase().replace(/^@/, '');
    const byName = this.getLiveHumanByFriendlyName(clean);
    if (byName) return byName;
    const byId = this._getAgent.get(`fleet:${clean}`);
    return byId && byId.human && !byId.dead ? this._hydrateAgent(byId) : null;
  }

  // Live humans, here or away, as { id, friendly_name }. The agents table is
  // small; this is cheap enough to read per call.
  liveHumans() {
    return this.db.prepare('SELECT id, friendly_name FROM agents WHERE human = 1 AND dead = 0').all();
  }

  resolveMostRecentSpokenHuman(agentId, candidateHumanIds = []) {
    const caller = String(agentId || '').trim();
    const candidates = (Array.isArray(candidateHumanIds) ? candidateHumanIds : [])
      .map(id => String(id || '').trim())
      .filter(Boolean);
    if (!caller || candidates.length === 0) return null;
    const placeholders = candidates.map(() => '?').join(',');
    const outRow = this.db.prepare(`
      SELECT r.agent_id AS human_id, e.timestamp AS ts, e.id AS event_id
      FROM events e
      JOIN recipients r ON r.event_id = e.id
      WHERE e.from_id = ?
        AND e.type IN ('chat', 'amend', 'delegate', 'report')
        AND r.agent_id IN (${placeholders})
      ORDER BY e.timestamp DESC, e.id DESC
      LIMIT 1
    `).get(caller, ...candidates);
    const inRow = this.db.prepare(`
      SELECT e.from_id AS human_id, r.timestamp AS ts, e.id AS event_id
      FROM recipients r
      JOIN events e ON e.id = r.event_id
      WHERE r.agent_id = ?
        AND e.from_id IN (${placeholders})
        AND e.type IN ('chat', 'amend', 'delegate', 'report')
      ORDER BY r.timestamp DESC, e.id DESC
      LIMIT 1
    `).get(caller, ...candidates);
    if (outRow && inRow) {
      if (outRow.ts !== inRow.ts) return outRow.ts > inRow.ts ? outRow.human_id : inRow.human_id;
      return (outRow.event_id || 0) >= (inRow.event_id || 0) ? outRow.human_id : inRow.human_id;
    }
    return outRow?.human_id || inRow?.human_id || null;
  }

  // Is this live name held by somebody other than `excludeId`? Narrower than
  // checkNameAvailable on purpose: that gate also rejects pseudo-labels and
  // names colliding with another agent's label, and the rename path this
  // serves has never rejected either. Widening it is a product change.
  nameTakenByOther(friendlyName, excludeId) {
    if (!friendlyName) return false;
    return !!this._nameTakenByOther.get(String(friendlyName), excludeId || '');
  }

  getAliveAgentsPage({ limit = 100, cursor = null } = {}) {
    this._ensureAgentRegistryLoaded();
    const size = Math.max(1, Math.min(Number(limit) || 100, 200));
    let afterGroupId = null;
    if (cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (typeof decoded.afterGroupId !== 'string') throw new Error('bad cursor');
        afterGroupId = decoded.afterGroupId;
      } catch {
        const error = new Error('invalid agents cursor');
        error.code = 'INVALID_CURSOR';
        throw error;
      }
    }

    const ordered = this._aliveAgentRosterView.list;
    const byId = new Map(ordered.map(agent => [agent.id, agent]));
    const childrenByParent = new Map();
    for (const agent of ordered) {
      if (!agent.parent_agent_id || !byId.has(agent.parent_agent_id)) continue;
      const children = childrenByParent.get(agent.parent_agent_id) || [];
      children.push(agent);
      childrenByParent.set(agent.parent_agent_id, children);
    }

    const visited = new Set();
    const groups = [];
    const appendFamily = (agent, family) => {
      if (!agent || visited.has(agent.id)) return;
      visited.add(agent.id);
      family.push(agent);
      for (const child of childrenByParent.get(agent.id) || []) appendFamily(child, family);
    };
    for (const agent of ordered) {
      if (agent.parent_agent_id && byId.has(agent.parent_agent_id)) continue;
      const family = [];
      appendFamily(agent, family);
      groups.push(family);
    }
    // Corrupt parent cycles must remain visible instead of disappearing.
    for (const agent of ordered) {
      if (visited.has(agent.id)) continue;
      const family = [];
      appendFamily(agent, family);
      groups.push(family);
    }
    const rosterIndex = new Map(ordered.map((agent, index) => [agent.id, index]));
    groups.sort((a, b) => {
      const aLatest = a.reduce((latest, agent) => {
        const value = agent.last_active || '';
        return value > latest ? value : latest;
      }, '');
      const bLatest = b.reduce((latest, agent) => {
        const value = agent.last_active || '';
        return value > latest ? value : latest;
      }, '');
      if (aLatest !== bLatest) return aLatest < bLatest ? 1 : -1;
      return (rosterIndex.get(a[0]?.id) ?? Number.MAX_SAFE_INTEGER)
        - (rosterIndex.get(b[0]?.id) ?? Number.MAX_SAFE_INTEGER);
    });

    let groupIndex = 0;
    if (afterGroupId) {
      const previousIndex = groups.findIndex(group => group[0]?.id === afterGroupId);
      if (previousIndex < 0) {
        const error = new Error('invalid agents cursor');
        error.code = 'INVALID_CURSOR';
        throw error;
      }
      groupIndex = previousIndex + 1;
    }

    const page = [];
    let lastGroupId = null;
    while (groupIndex < groups.length) {
      const family = groups[groupIndex];
      if (page.length > 0 && page.length + family.length > size) break;
      page.push(...family);
      lastGroupId = family[0]?.id || null;
      groupIndex += 1;
    }
    const nextCursor = groupIndex < groups.length && lastGroupId
      ? Buffer.from(JSON.stringify({ afterGroupId: lastGroupId })).toString('base64url')
      : null;
    return { agents: page, nextCursor };
  }

  // The agents panel materializes this roster in pages, but its footer is an
  // aggregate over the whole non-dead roster.  Keep that distinction explicit:
  // callers must not derive footer counts from a page or virtualized rows.
  // Counting is a JOIN, and the two sides of it live on different threads.
  // Roster membership is here; which agents have positive daemon/process
  // evidence is on the main thread. So one side has to cross.
  //
  // Shipping the roster OUT to be counted was measured and rejected: p99
  // 63/75/120 ms at 1000/5000/9000 rows, on every agents-delta broadcast, which
  // costs more than the freeze the worker was moved to remove. Maintaining an
  // awake set incrementally on the main thread was rejected too — agent-row and
  // seat changes have no hook, so it needs an invalidation map that is complete,
  // and an incomplete one yields a count that is WRONG rather than stale.
  //
  // So the two small main-thread facts come IN, and the join happens here. A
  // few dozen flat strings each way; the answer is three numbers.
  //
  // THESE ARE PARAMETERS. THEY ARE NOT STORED.
  //
  // Nothing on this instance remembers liveEvidenceIds or humanHereIds after
  // this call returns, and nothing else may read them. That is deliberate
  // and it is the condition on which this design was accepted: a retained copy
  // of live state is the thing that goes stale and reaps working agents, and a
  // set sitting on the store as a field would look authoritative enough that the
  // next reader routes off it. The store is TOLD who is alive for the duration
  // of one computation; it never decides, and it never remembers.
  //
  // This recomputes the same predicate the roster-wide version computed, from
  // the same inputs — it is not a cache and not an approximation. Human
  // presence is the current aggregate browser-connection set supplied by the
  // main thread; last_seen and TTLs do not define it.
  getAliveAgentCounts({ liveEvidenceIds = [], humanHereIds = [] } = {}) {
    this._ensureAgentRegistryLoaded();
    const alive = liveEvidenceIds instanceof Set ? liveEvidenceIds : new Set(liveEvidenceIds);
    const here = humanHereIds instanceof Set ? humanHereIds : new Set(humanHereIds);
    const totals = { awake: 0, hibernating: 0, total: 0 };
    for (const agent of this._aliveAgentRosterView.list) {
      totals.total += 1;
      if (this._countsAsAwake(agent, alive, here)) totals.awake += 1;
      else totals.hibernating += 1;
    }
    return totals;
  }

  // fleetRosterCategory(agent) === 'awake', with the projection inlined against
  // the row's own fields. Mirrors projectAgentRuntimeStatus branch for branch:
  // dead, then human by browser presence, then shell, then positive evidence
  // from the daemon. Anything else is hibernating.
  //
  // Note what this does NOT consult: agent.runtime_status. It computes from
  // dead / human / presence / evidence directly.
  //
  // The shell branch is kept although isFleetRosterAgent already excludes shells
  // from the roster this iterates. It costs one property read, and it keeps this
  // predicate a faithful mirror of the projection rather than something that is
  // only correct given a filter applied somewhere else.
  _countsAsAwake(agent, aliveIds, humanHereIds) {
    if (!agent || agent.dead) return false;
    if (agent.human) return humanHereIds.has(agent.id);
    if (agent.metadata?.shell) return false;
    return aliveIds.has(agent.id);
  }

  /**
   * An agent's open tasks die when the agent does.
   *
   * Called from markDead(), the one place an agent stops being current. Without
   * this, every death leaves its tasks open forever and the active-task list
   * grows without bound; 851 rows had accumulated by 2026-07-26, 688 of them on
   * agents that were dead or whose row was gone.
   */
  retireTasksForGoneAgent(id, why) {
    const open = this.getActiveTasksForGoneAgent(id);
    const retired = [];
    for (const task of open) {
      const result = this.retireTask(task, { reason: `${why} — task closed with its agent`, retiredBy: 'system' });
      if (result) retired.push(result.task_id);
    }
    return retired;
  }

  // P3 belt: the open tasks that MEAN this agent — by id, plus any still
  // verbatim-keyed by a name that normalizes to this row now. Catches tasks
  // the creation hook never saw (row deleted, name rotated while dead). One
  // predicate shared by retireTasksForGoneAgent and failServerMintShell's
  // retract loop — no per-path special cases. A verbatim key that now
  // resolves to a DIFFERENT live agent is not caught: the name's current
  // holder owns it.
  getActiveTasksForGoneAgent(id) {
    const open = new Map();
    for (const task of this.getActiveTasksByAgent(id)) open.set(task.id, task);
    const row = this._getAgent.get(id);
    const name = row?.friendly_name || null;
    if (name && !String(name).startsWith('fleet:')) {
      for (const task of this.getActiveTasksByAgent(name)) {
        if (open.has(task.id)) continue;
        if (this.normalizeTaskAgentKey(task.agent) === id) open.set(task.id, task);
      }
    }
    return [...open.values()];
  }

  updateHeartbeat(id) {
    const _t0 = Date.now();
    this._updateAgentLastSeen.run(new Date().toISOString(), id);
    this._syncAgentRegistry(id);
    const _dt = Date.now() - _t0; if (_dt > 100) process.stderr.write(`[hb-slow] ${_dt}ms id=${id}\n`);
  }

  /**
   * Did this agent ever actually run?
   *
   * Skip's rule: nothing kills an agent except a manual operation — with one
   * carve-out he named, which is the whole reason this predicate exists:
   *
   *   "if an agent never exists, and we [made] a binding for them, and then we
   *    fail to actually have a process ever, then we can release the name."
   *
   * A reservation that never became a process was never an agent, so releasing
   * it is not a death. Anything that HAS run stays, however lost we are about
   * where it sits — a missing seat, an unreachable process and a silent socket
   * are all things to recover from, never grounds to kill.
   *
   * Evidence of having run is anything only a live process can produce: a
   * harness session or resume handle, or activity after registration. Note that
   * `last_seen` alone is NOT evidence — registration itself stamps it, so a seat
   * reservation that never launched still carries one.
   */
  hasEverRun(id) {
    const row = this._getAgent.get(id);
    if (!row) return false;
    if (row.last_active) return true;
    const ev = this.db.prepare(
      'SELECT 1 FROM events WHERE from_id = ? OR agent_id = ? LIMIT 1'
    ).get(id, id);
    return !!ev;
  }

  // The route is NOT deleted here, and that is the point.
  //
  // A route records which machine owns this agent. That does not stop being
  // true when the agent dies. Deleting it on death threw the record away and
  // `markAlive` never rebuilt it — death destroyed the route, resurrection
  // restored only the flag.
  //
  // ERRATUM, 2026-08-17: this paragraph used to say the server could not
  // reconstruct a route, because `setAgentDaemonRoute` was "called from exactly
  // one place in the server, at mint". That was true when it was written and is
  // no longer. `main` has two production call sites and NEITHER is mint: the
  // login path writes `routeProof.daemon_key` (`aee3b2175`), and the
  // `agent-route` message handler writes what the daemon announces
  // (`26dde4557`). Both landed after this comment.
  //
  // The conclusion below still holds; the reason given for it does not, and
  // anyone deciding something adjacent from that sentence would be reasoning
  // from a premise two later commits falsified. Cited by commit and by what the
  // call site IS, deliberately — an earlier draft of this erratum gave line
  // numbers, and they were stale within the hour.
  //
  // The result was an agent that is alive, running, and permanently
  // unreachable, with no operation available to repair it: `wake` reports
  // success and changes nothing, `enlist` refuses ("already enrolled"), and
  // `reanimate` refuses with "a route is written only at mint and is never
  // re-established". Six call sites reach markDead, including a reaper and a
  // sweep, so this needed one of them to be wrong once.
  //
  // Keeping the row required making one implicit test explicit: `agentRouteOrError`
  // relied on the route's absence to reject dead agents, so it now checks `dead`
  // itself. Roster and chat-recipient resolution already filtered on `dead`
  // directly and are unaffected. A route to a dead agent therefore still routes
  // nothing — it only means that if the agent comes back, it is reachable again.
  // A dead agent's wiretaps and subscriptions end with it.
  //
  // They used to outlive it. `resolveWiretaps` walks every live tap on the main
  // thread for EVERY event, so a tap nobody will ever read still costs on every
  // message the fleet sends. Measured on live 2026-09-12: 20,843 live wiretaps
  // and 130,380 live subscriptions against 61,302 agents — none of them ever
  // ended, because `endWiretapsByAgent` existed and had no caller. That path's
  // own comments record it being tuned twice at ~1,300 agents and ~2,000 taps;
  // it was running at ten times that and the per-event cost only grows.
  // `at` is accepted and unused: ending the taps and subscriptions is the
  // schema's job now -- `trg_agents_death_ends_subscriptions` and its wiretap
  // twin fire on the flag itself, so every writer that marks an agent dead gets
  // the cleanup, not just this one. Doing it here as well would be a second
  // mechanism for one fact, and the two would drift.
  markDead(id, _at = new Date().toISOString()) {
    this.db.prepare('UPDATE hosted_owner_labels SET revoked_at = COALESCE(revoked_at, ?) WHERE recipient_id = ?').run(_at, id);
    this._markAgentDead.run(id);
    this.retireTasksForGoneAgent(id, 'agent marked dead');
    this._bustAgentsCache();
    this._syncAgentRegistry(id);
    this._bustSubscriptionTapCache();
    this._resolvableWiretapCache = null;
  }

  retirePendingShell(id) {
    const changed = this.db.transaction(() => this._retirePendingShell.run(id).changes === 1)();
    if (!changed) return false;
    this.retireTasksForGoneAgent(id, 'pending shell terminally absent');
    this._bustAgentsCache();
    this._syncAgentRegistry(id);
    return true;
  }

  // The two mandatory delivery slots — `to:me` for mail addressed to the
  // agent itself, `to:my_labels` for mail addressed to a set it sits in — both
  // ended by death (trg_agents_death_ends_subscriptions), both reseeded here.
  // markAlive used to reseed only `to:me`: a reanimated agent that had held the
  // group slot came back with half its delivery and no record of the loss.
  // Measured 2026-09-21 on skip-math-team-sol: killed, then revived through a
  // path that cleared `dead` without markAlive at all, leaving zero live
  // subscriptions while `reanimate` refused `not dead`. The PM hand-restored
  // `to:skip-math-team-sol` + `to:my_labels` over the missing canonical
  // `to:me`, which delivered by name but left the DB invariant — every agent
  // holds the semantic mandatory `to:me` row — unrepaired.
  _reseedMandatoryDeliverySlots(id) {
    this.ensureSubscription({
      owner: id, query: 'to:me',
      notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY, createdBy: id, mandatory: true,
    });
    this.ensureSubscription({
      owner: id, query: DEFAULT_SUBSCRIPTION_QUERY,
      notificationPolicy: DEFAULT_SUBSCRIPTION_POLICY, createdBy: id, mandatory: true,
    });
  }

  markAlive(id) {
    const agent = this.getAgent(id);
    if (!agent) throw new Error('agent not found');
    if (agent.human) throw new Error('cannot reanimate a human');
    if (!agent.dead) return agent;
    const liveNamesakes = agent.friendly_name
      ? this._getLiveAgentsByFriendlyName.all(agent.friendly_name)
      : [];
    const holder = liveNamesakes.find(row => row.id !== id);
    if (holder) {
      throw new Error(`cannot reanimate ${id}: live agent ${holder.id} already holds name "${agent.friendly_name}"`);
    }
    this.db.transaction(() => {
      this._markAgentAlive.run(id);
      // Death ends every subscription including the mandatory slots
      // (trg_agents_death_ends_subscriptions — the rows are ended, not deleted,
      // so ending them again would be refused by
      // trg_subscriptions_mandatory_unendable's owner-alive check... the owner is
      // dead here, so the check stays quiet). Without this reseed a reanimated
      // agent has no direct subscription: chat resolves no match,
      // deliveryDecision stays null, and the send path crashed dereferencing it.
      this._reseedMandatoryDeliverySlots(id);
    })();
    // The dead-identity login notice is armed once per death episode, and
    // reanimate is the operation that makes the fact it reported untrue, so
    // clearing it here is what re-arms it. Not a clock, and not the notifier's
    // own bookkeeping: the flag means "this agent's processes are being refused
    // and someone has been told", which stops being true exactly now.
    this.clearDeadIdentityLoginNotice(id);
    this._bustAgentsCache();
    this._syncAgentRegistry(id);
    this._bustSubscriptionTapCache();
    return this.getAgent(id);
  }

  // Both keys death wrote: the notice arming flag and the owner recorded to
  // receive it. Revival makes each untrue, and leaving the owner behind would
  // address the next death's notice to whoever was waiting on the last one.
  clearDeadIdentityLoginNotice(id) {
    const row = this._getAgent.get(id);
    if (!row?.metadata) return;
    let metadata;
    try { metadata = JSON.parse(row.metadata); } catch { return; }
    if (typeof metadata !== 'object' || metadata === null) return;
    const keys = ['deadIdentityLoginRefused', 'retiredNoticeOwner'].filter(k => k in metadata);
    if (!keys.length) return;
    for (const k of keys) delete metadata[k];
    this.db.prepare('UPDATE agents SET metadata = ? WHERE id = ?')
      .run(JSON.stringify(metadata), id);
  }

  // The resolvable-subscription cache is the answer to a query that JOINs
  // `agents ... AND a.dead = 0`, so it is a function of the agents table as much
  // as of the subscriptions table — but only subscription writes ever busted it.
  // A reanimated agent whose row was absent when the cache was last built stayed
  // absent: every message to it resolved `no_direct_subscription` and no wake was
  // requested, until some unrelated agent's mint happened to write a subscription
  // row and rebuild the cache. That is the on-and-off — whether an agent gets
  // notified depended on the order of two events nobody was watching.
  _bustSubscriptionTapCache() {
    this._resolvableSubscriptionWiretapCache = null;
  }

  async renameAgentFriendlyName(id, friendlyName, { actorId = null, reason = 'rename', prettyName = undefined } = {}) {
    const agent = this._getAgent.get(id);
    if (!agent) throw new Error('agent not found');
    const oldName = agent.friendly_name || null;
    const newName = friendlyName || null;
    // The one-namespace rule lives here, not only at the call sites: names and
    // labels share one namespace, so a rename onto a live label or a reserved
    // routing word is the same collision a label add would be. Every caller
    // reaches this write, so gating here closes the direct-call path too.
    if (newName && newName !== oldName) {
      const collisions = this.checkNameAvailable([newName], { excludeId: id, asFriendlyName: true });
      if (collisions.length) throw new Error(this.labelCollisionMessage(collisions));
    }
    this.db.transaction(() => {
      this.db.prepare('UPDATE agents SET friendly_name = ?, pretty_name = ? WHERE id = ?')
        .run(newName, prettyName === undefined ? null : serializePrettyName(prettyName), id);
      this._bustAgentsCache();
      this._syncAgentRegistry(id);
    })();
    await this.lifecycle('rename', id, `${oldName || id} -> ${newName || '(unnamed)'}`, {
      actorId,
      reason,
      oldName,
      newName,
    });
    return this.getAgent(id);
  }

  updateAgentMeta(id, patch) {
    // Merge patch into agent metadata JSON blob — no schema migration needed
    const row = this._getAgent.get(id);
    if (!row) return;
    let metadata;
    try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch (e) { console.warn(`[fleet-store] corrupt metadata JSON for agent ${id}, resetting: ${e.message}`); metadata = {}; }
    if (typeof metadata !== 'object' || metadata === null) metadata = {};
    Object.assign(metadata, patch);
    this.db.prepare('UPDATE agents SET metadata = ? WHERE id = ?')
      .run(JSON.stringify(metadata), id);
    this._syncAgentRegistry(id);
  }

  updateAgentActivityHealth(id, patch, helloTiming = false) {
    const startedAt = helloTiming ? performance.now() : null;
    const timing = helloTiming ? { stage_ms: {}, skipped_stages: [] } : null;
    let stageStartedAt = startedAt;
    const markTiming = timing ? stage => {
      const now = performance.now();
      timing.stage_ms[stage] = now - stageStartedAt;
      stageStartedAt = now;
    } : null;
    const row = this._getAgent.get(id);
    markTiming?.('current_row_read');
    if (!row) return null;
    let metadata;
    try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch (e) { console.warn(`[fleet-store] corrupt metadata JSON for agent ${id}, resetting: ${e.message}`); metadata = {}; }
    if (typeof metadata !== 'object' || metadata === null) metadata = {};
    const previous = metadata.activityHealth || null;
    const health = normalizeActivityHealth({
      state: patch.state,
      boundary: patch.boundary,
      reason: patch.reason,
      ts: patch.ts,
      lastKnownGoodAt: patch.lastKnownGoodAt || previous?.lastKnownGoodAt || null,
      lastActivityAt: patch.lastActivityAt || previous?.lastActivityAt || null,
    });
    metadata.activityHealth = health;
    markTiming?.('metadata_preparation');
    const statement = this.db.prepare('UPDATE agents SET metadata = ? WHERE id = ?');
    markTiming?.('statement_preparation');
    const serializedMetadata = JSON.stringify(metadata);
    markTiming?.('metadata_serialization');
    statement.run(serializedMetadata, id);
    markTiming?.('update_execution');
    const agent = this._syncAgentRegistry(id, markTiming);
    if (timing) {
      timing.skipped_stages = [
        'current_row_read', 'metadata_preparation', 'statement_preparation',
        'metadata_serialization', 'update_execution', 'resolved_set_invalidation',
        'registry_after_image_read', 'all_agent_registry_update', 'alive_roster_registry_update',
      ].filter(stage => !Object.hasOwn(timing.stage_ms, stage));
      timing.store_method_ms = performance.now() - startedAt;
      return { agent, previous, health, health_write_timing: timing };
    }
    return { agent, previous, health };
  }

  updateAgentActivityHealthIncidents(id, incidents) {
    const row = this._getAgent.get(id);
    if (!row) return null;
    let metadata;
    try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch (e) { console.warn(`[fleet-store] corrupt metadata JSON for agent ${id}, resetting: ${e.message}`); metadata = {}; }
    if (typeof metadata !== 'object' || metadata === null) metadata = {};
    metadata.activityHealthIncidents = incidents && typeof incidents === 'object' ? incidents : {};
    this.db.prepare('UPDATE agents SET metadata = ? WHERE id = ?')
      .run(JSON.stringify(metadata), id);
    this._syncAgentRegistry(id);
    return this.getAgent(id);
  }


  // ---- Lineage management ----

  getOrCreateLineage(friendlyName) {
    let row = this.db.prepare('SELECT * FROM lineages WHERE friendly_name = ?').get(friendlyName);
    if (row) {
      row.labels = row.labels ? JSON.parse(row.labels) : [];
      return row;
    }
    const id = 'lineage:' + crypto.randomUUID().slice(0, 8);
    this.db.prepare('INSERT INTO lineages (id, friendly_name, labels, created_at) VALUES (?, ?, ?, ?)')
      .run(id, friendlyName, '[]', Date.now());
    return { id, friendly_name: friendlyName, labels: [], created_at: Date.now() };
  }

  getLineage(idOrName) {
    let row = this.db.prepare('SELECT * FROM lineages WHERE id = ? OR friendly_name = ?').get(idOrName, idOrName);
    if (!row) return null;
    row.labels = row.labels ? JSON.parse(row.labels) : [];
    return row;
  }

  // Current named roster. Stack position is returned as data; names remain
  // opaque atoms and are never interpreted by the store.
  // TODO(delete): dead path. Nothing calls this. Delete it, its manifest entry,
  // and its shape in fleet-store-client.mjs. It loads every active stack row for
  // a lineage and maps each through two whole-record transforms; live on
  // 2026-09-12 there were 4,210 active stack rows.
  getLineageRoster(lineageId) {
    return this.db.prepare(
      `SELECT agents.*, lineages.friendly_name AS lineage_name, stack.stack_index
       FROM lineage_stack_entries stack
       JOIN agents ON agents.id = stack.fleet_id
       LEFT JOIN lineages ON lineages.id = stack.lineage_id
       WHERE stack.lineage_id = ? AND stack.active = 1
         AND agents.friendly_name IS NOT NULL AND agents.dead = 0
       ORDER BY stack.stack_index`
    ).all(lineageId).map(r => this.projectAgentDaemonRoute(this._hydrateAgent(r)));
  }

  // The lineage this agent currently occupies a stack slot on, or null.
  getActiveStackEntry(agentId) {
    if (!agentId) return null;
    return this.db.prepare(
      'SELECT lineage_id FROM lineage_stack_entries WHERE fleet_id = ? AND active = 1'
    ).get(agentId) || null;
  }

  // The live active stack (ascending by position) for a lineage.
  _activeStack(lineageId) {
    return this.db.prepare(
      'SELECT fleet_id, stack_index, entered_at FROM lineage_stack_entries WHERE lineage_id = ? AND active = 1 ORDER BY stack_index'
    ).all(lineageId);
  }

  // Apply Todd-computed exact names for a re-seat. Two-phase to dodge the
  // (friendly_name unique) index: null every affected name first (NULLs don't
  // collide), then set each final name (all targets now free) through the
  // event-emitting rename. The server NEVER computes these names — Todd passes
  // them in. Every agent vacating a named slot must be in the list (→ its new
  // name or null) so the name it holds is freed for whoever takes it.
  async _applyNameAssignments(nameAssignments, { actorId = null, reason = 'stack' } = {}) {
    if (!nameAssignments || !nameAssignments.length) return;
    const finalNames = new Map(
      this.db.prepare('SELECT id, friendly_name FROM agents WHERE dead = 0').all()
        .map(row => [row.id, row.friendly_name])
    );
    for (const { fleetId, friendlyName } of nameAssignments) {
      finalNames.set(fleetId, friendlyName || null);
    }
    for (const { fleetId, labels } of nameAssignments) {
      if (labels === undefined) continue;
      for (const label of this._normalizeCompleteLabels(labels)) {
        const holder = [...finalNames].find(([id, name]) => id !== fleetId && name === label);
        if (holder) throw new Error(`Label collision: ${label}`);
      }
    }
    this.db.transaction(() => {
      const clear = this.db.prepare('UPDATE agents SET friendly_name = NULL, pretty_name = NULL WHERE id = ?');
      for (const { fleetId } of nameAssignments) {
        clear.run(fleetId);
      }
      this._bustAgentsCache();
    })();
    for (const { fleetId, labels } of nameAssignments) {
      if (labels !== undefined) {
        this.mutateAgentLabels(fleetId, 'replace', labels, { actorId });
      }
    }
    for (const { fleetId, friendlyName, prettyName } of nameAssignments) {
      await this.renameAgentFriendlyName(fleetId, friendlyName || null, { actorId, reason, prettyName });
    }
  }

  // ---- CP3: the atomic re-seat primitive ----
  // The server stores opaque stack POSITIONS and never derives a name. The caller
  // (Todd) passes `nameAssignments` = [{ fleetId, friendlyName }] it has already
  // computed; those are applied via renameAgentFriendlyName() (each atomic +
  // event-emitting) right after the stack transaction. Every op returns the set
  // of affected ids so the route wrapper does exactly one broadcastState().
  //
  // Position mutations run in a single transaction. To respect the
  // (lineage_id, stack_index) WHERE active=1 unique index, a shifted member's
  // position-tenure is CLOSED and re-opened at its new index (history preserved),
  // processed in an order that always frees the target slot first: descending for
  // a downward push, ascending for an upward pop.

  // Seat `incomingId` at `position` (default top=0), pushing active members at
  // index >= position down by one.
  async adoptIntoLineage({ lineageId, incomingId, position = 0, reason = 'adopt', actorId = null, nameAssignments = [] }) {
    const now = Date.now();
    const affected = new Set();
    this.db.transaction(() => {
      const active = this._activeStack(lineageId);
      const closeOne = this.db.prepare('UPDATE lineage_stack_entries SET active=0, exited_at=? WHERE lineage_id=? AND fleet_id=? AND stack_index=? AND active=1');
      const insert = this.db.prepare("INSERT INTO lineage_stack_entries (lineage_id, fleet_id, stack_index, active, entered_at, entry_reason) VALUES (?, ?, ?, 1, ?, ?)");
      const incomingActive = active.find(a => a.fleet_id === incomingId);
      if (incomingActive) closeOne.run(now, lineageId, incomingId, incomingActive.stack_index);
      const rest = active.filter(a => a.fleet_id !== incomingId);
      const pos = Math.max(0, Math.min(position, rest.length));
      const toShift = rest.filter(a => a.stack_index >= pos).sort((x, y) => y.stack_index - x.stack_index);
      let tick = 0;
      for (const r of toShift) {
        closeOne.run(now, lineageId, r.fleet_id, r.stack_index);
        insert.run(lineageId, r.fleet_id, r.stack_index + 1, now + (++tick), reason);
        affected.add(r.fleet_id);
      }
      insert.run(lineageId, incomingId, pos, now + (++tick), reason);
      affected.add(incomingId);
      this.db.prepare('UPDATE agents SET lineage_id = ? WHERE id = ?').run(lineageId, incomingId);
      this._bustAgentsCache();
    })();
    await this._applyNameAssignments(nameAssignments, { actorId, reason: `stack-${reason}` });
    for (const { fleetId } of nameAssignments) affected.add(fleetId);
    return { lineageId, affected: [...affected] };
  }

  // Seat an existing fleet id at the top of a lineage.
  pushExisting(lineageId, incomingId, nameAssignments = [], opts = {}) {
    return this.adoptIntoLineage({ lineageId, incomingId, position: 0, reason: 'push-existing', nameAssignments, ...opts });
  }

  // Close the top holder and shift everyone below up by one. The popped agent
  // leaves current membership (its history rows remain).
  async pop(lineageId, nameAssignments = [], { reason = 'pop', actorId = null } = {}) {
    const now = Date.now();
    const affected = new Set();
    let popped = null;
    let successor = null;
    this.db.transaction(() => {
      const active = this._activeStack(lineageId);
      if (active.length === 0) return;
      const top = active[0];
      popped = top.fleet_id;
      successor = active[1]?.fleet_id || null;
      const closeOne = this.db.prepare('UPDATE lineage_stack_entries SET active=0, exited_at=? WHERE lineage_id=? AND fleet_id=? AND stack_index=? AND active=1');
      const insert = this.db.prepare("INSERT INTO lineage_stack_entries (lineage_id, fleet_id, stack_index, active, entered_at, entry_reason) VALUES (?, ?, ?, 1, ?, ?)");
      closeOne.run(now, lineageId, top.fleet_id, top.stack_index);
      affected.add(top.fleet_id);
      const rest = active.slice(1).sort((x, y) => x.stack_index - y.stack_index);
      let tick = 0;
      for (const r of rest) {
        closeOne.run(now, lineageId, r.fleet_id, r.stack_index);
        insert.run(lineageId, r.fleet_id, r.stack_index - 1, now + (++tick), reason);
        affected.add(r.fleet_id);
      }
      this.db.prepare('UPDATE agents SET lineage_id = NULL WHERE id = ?').run(top.fleet_id);
      if (successor) this.transferTasks(top.fleet_id, successor);
      this._bustAgentsCache();
    })();
    await this._applyNameAssignments(nameAssignments, { actorId, reason: `stack-${reason}` });
    for (const { fleetId } of nameAssignments) affected.add(fleetId);
    return { lineageId, popped, affected: [...affected] };
  }

  // Replace the exact stack position held by `recipientId` with `incomingId`.
  // The anywhere-op — no shift of other members.
  async swap(recipientId, incomingId, nameAssignments = [], { reason = 'swap', actorId = null } = {}) {
    const now = Date.now();
    const affected = new Set();
    let lineageId = null, idx = null;
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT lineage_id, stack_index FROM lineage_stack_entries WHERE fleet_id = ? AND active = 1').get(recipientId);
      if (!row) throw new Error('swap recipient is not on any active stack');
      lineageId = row.lineage_id; idx = row.stack_index;
      this.db.prepare('UPDATE lineage_stack_entries SET active=0, exited_at=?, replaced_by=? WHERE lineage_id=? AND fleet_id=? AND stack_index=? AND active=1')
        .run(now, incomingId, lineageId, recipientId, idx);
      this.db.prepare("INSERT INTO lineage_stack_entries (lineage_id, fleet_id, stack_index, active, entered_at, entry_reason) VALUES (?, ?, ?, 1, ?, ?)")
        .run(lineageId, incomingId, idx, now, reason);
      this.db.prepare('UPDATE agents SET lineage_id = ? WHERE id = ?').run(lineageId, incomingId);
      this.db.prepare('UPDATE agents SET lineage_id = NULL WHERE id = ?').run(recipientId);
      this._bustAgentsCache();
      affected.add(recipientId); affected.add(incomingId);
    })();
    await this._applyNameAssignments(nameAssignments, { actorId, reason: `stack-${reason}` });
    for (const { fleetId } of nameAssignments) affected.add(fleetId);
    return { lineageId, stackIndex: idx, affected: [...affected] };
  }

  // Current active stack members, top-first, hydrated.
  getStack(lineageId) {
    const rows = this._activeStack(lineageId);
    return rows.map(r => {
      const a = this.getAgent(r.fleet_id);
      return a ? { ...a, stack_index: r.stack_index } : { id: r.fleet_id, stack_index: r.stack_index };
    });
  }

  getLineageHistory(lineageId) {
    return this.db.prepare(
      'SELECT * FROM lineage_stack_entries WHERE lineage_id = ? ORDER BY entered_at'
    ).all(lineageId);
  }

  getLineageFleetIds(lineageId) {
    const rows = this.db.prepare(
      'SELECT DISTINCT fleet_id FROM lineage_stack_entries WHERE lineage_id = ?'
    ).all(lineageId);
    return rows.map(r => r.fleet_id);
  }


  _hydrateAgent(row) {
    const lastActive = row.last_active || null
    const metadata = row.metadata ? JSON.parse(row.metadata) : null
    const { usage_limit_json: usageLimitJson, ...stored } = row
    const baseAgent = {
      ...stored,
      labels: row.labels ? JSON.parse(row.labels) : [],
      dead: !!row.dead,
      human: !!row.human,
      is_manager: !!row.is_manager,
      metadata,
      pretty_name: parsePrettyName(row.pretty_name),
      last_active: lastActive,
      lineage_id: row.lineage_id || null,
      usage_limit: usageLimitFromJson(usageLimitJson),
      // Names are opaque atoms. Stack position is separate lineage data.
      lineage_name: row.lineage_name || null,
      // The seat facts the runtime projection needs, and only those three.
      // Route STATE is not decided here: whether a routable-looking seat is
      // actually reachable depends on which daemons currently hold a socket,
      // which is main-thread knowledge. This thread reports what the route
      // authority says; the main thread applies the daemon check.
      route_present: !!row.route_present,
      route_daemon_key: row.route_daemon_key || null,
      runtime_status: this._runtimeStatusByAgent?.get(row.id) || (row.dead && !row.human
        ? runtimeState(RUNTIME_KIND.AI, RUNTIME_STATUS.DEAD)
        : null),
    }
    return baseAgent;
  }

  // ---- Task state management ----

  // Cloud dispatch receipts belong to the canonical notification event. They
  // survive transport-operation pruning and do not form another queue/store.
  claimHostedDispatch({ recipientId, eventId, routeKey, mode }) {
    return this.db.transaction(() => {
      const agent = this.getAgent(recipientId);
      const event = this.getEventById(eventId);
      if (!agent || agent.dead || agent.human || !event?.recipients?.includes(recipientId)) throw new Error('Cloud dispatch requires a live nonhuman addressee');
      const metadata = event.metadata || {};
      const prior = metadata.hosted_dispatch?.[recipientId];
      if (prior && prior.routeKey !== routeKey) throw new Error('Cloud event was already dispatched through another configured route');
      if (prior) return { claimed: false, dispatch: prior.state === 'dispatching' ? { ...prior, state: 'unknown', reason: 'Prior dispatch may have reached the provider; no automatic retry' } : prior };
      if (!this.isUnreadPending(eventId, recipientId)) throw new Error('Cloud event is no longer unread');
      const dispatch = { id: crypto.randomUUID(), routeKey, mode, state: 'dispatching', createdAt: new Date().toISOString() };
      this._updateEventMetadata.run(JSON.stringify({ hosted_dispatch: { [recipientId]: dispatch } }), eventId);
      return { claimed: true, dispatch };
    })();
  }

  finishHostedDispatch({ recipientId, eventId, dispatchId, result }) {
    return this.db.transaction(() => {
      const event = this.getEventById(eventId);
      const prior = event?.metadata?.hosted_dispatch?.[recipientId];
      if (!prior || prior.id !== dispatchId || prior.state !== 'dispatching') throw new Error('Cloud dispatch claim changed');
      if (!['queued', 'started', 'refused', 'unknown'].includes(result?.state)) throw new Error('Invalid cloud dispatch result');
      const dispatch = { ...prior, ...result, id: prior.id, routeKey: prior.routeKey, mode: prior.mode, executionVerified: false, updatedAt: new Date().toISOString() };
      this._updateEventMetadata.run(JSON.stringify({ hosted_dispatch: { [recipientId]: dispatch } }), eventId);
      return dispatch;
    })();
  }

  checkpointHostedTask({ recipientId, taskId, eventId, dispatchId, checkpoint, result }) {
    let inserted;
    const task = this.db.transaction(() => {
      const current = this.getTask(taskId);
      const event = this.getEventById(eventId);
      const dispatch = event?.metadata?.hosted_dispatch?.[recipientId];
      if (!current || current.agent !== recipientId || ['done', 'retracted'].includes(current.status)) throw new Error('Cloud task is not open and owned by this collaborator');
      if (event?.task_id !== taskId) throw new Error('Cloud event does not identify this task');
      if (!dispatch || dispatch.id !== dispatchId || !['queued', 'started'].includes(dispatch.state)) throw new Error('Cloud task requires an accepted dispatch');
      if (typeof checkpoint !== 'string' || !checkpoint.trim() || checkpoint.length > 16000 || (result !== undefined && (typeof result !== 'string' || result.length > 32000))) throw new Error('Cloud checkpoint/result must be bounded text');
      const existing = current.metadata?.hosted_work;
      if (existing && existing.dispatchId !== dispatchId && existing.result === undefined) throw new Error('Cloud task is already claimed by another run');
      const work = { eventId, dispatchId, sessionId: dispatch.sessionId, sessionUrl: dispatch.sessionUrl, checkpoint, ...(result === undefined ? {} : { result }), updatedAt: new Date().toISOString() };
      this.upsertTask({ ...current, status: 'working', metadata: { ...current.metadata, hosted_work: work } });
      inserted = this._insertTaskStateEvent({ taskId, agentId: recipientId, actorId: recipientId, status: 'working', detail: { hosted_work: work }, timestamp: work.updatedAt });
      return this.getTask(taskId);
    })();
    this._notifyEvent(inserted);
    return task;
  }

  // Normalize the agent key at the single point where tasks enter the store, so a
  // task keyed by a friendly name cannot exist rather than being compensated for on
  // every read. getTaskByAgent used to carry a read-time fallback that re-queried by
  // friendly_name; that made the bad state representable AND handled forever.
  //
  // Fast path: a `fleet:`-prefixed key is already canonical and costs nothing. Any
  // other value is resolved through findAgent (which handles names and
  // lineage:phase). If it cannot be resolved we keep it verbatim -- an id cannot be
  // invented -- but we say so, because an unresolvable agent key is exactly the
  // state this is meant to prevent and it must not pass silently.
  normalizeTaskAgentKey(agentKey) {
    if (!agentKey || String(agentKey).startsWith('fleet:')) return agentKey;
    const resolved = this.findAgent(agentKey);
    if (resolved?.id) return resolved.id;
    console.warn(`[tasks] unresolvable agent key kept verbatim: ${String(agentKey).slice(0, 80)}`);
    return agentKey;
  }

  upsertTask(task) {
    this._writeTask(task);
    this._queueTaskDocChange({ type: 'update', task, actor: task.agent });
    this._queueTaskDelta({ type: 'upsert', task: this.getTask(task.id) });
  }

  _writeTask(task) {
    const existing = task.id ? this.getTask(task.id) : null;
    if (existing?.metadata?.choice?.answer && !task.metadata?.choice?.answer)
      throw new Error(`Choice task ${task.id} was already answered`);
    const updatedAt = existing
      ? (task.updated_at && task.updated_at !== existing.updated_at ? task.updated_at : new Date().toISOString())
      : (task.updated_at || task.completed_at || task.last_checked || task.delegated_at || new Date().toISOString());
    this._upsertTask.run(
      task.id,
      this.normalizeTaskAgentKey(task.agent),
      task.description || null,
      task.message || null,
      task.delegated_by || null,
      task.delegated_at || null,
      task.status || 'pending',
      task.acknowledged ? 1 : 0,
      task.completed_at || null,
      task.last_checked || null,
      updatedAt,
      task.blockedBy ? JSON.stringify(task.blockedBy) : null,
      task.success_criteria ? JSON.stringify(task.success_criteria) : null,
      task.reported ? 1 : 0,
      task.synthetic ? 1 : 0,
      task.metadata ? JSON.stringify(task.metadata) : null
    );
  }

  // Native delivery already happened. Commit its addressed history and task
  // together, then publish the ordinary store event to connected readers.
  recordNativeSubagentEvent({ parent_agent_id: parentId, child_agent_id: childId, harness,
    source_session_id: session, record_id: record, kind, direction, text, subject, timestamp }, daemonKey) {
    const completionOnly = kind === 'return' && text == null;
    if (!['claude', 'codex', 'agy'].includes(harness) || !session || !record ||
        !['spawn', 'message', 'return'].includes(kind) || !['to_child', 'to_parent'].includes(direction) ||
        (kind === 'spawn' && direction !== 'to_child') || (kind === 'return' && direction !== 'to_parent') ||
        (!completionOnly && (typeof text !== 'string' || !text.trim())) || !Number.isFinite(Date.parse(timestamp))) {
      throw new Error('invalid native subagent event');
    }
    const child = this.getAgent(childId);
    if (!parentId || child?.parent_agent_id !== parentId || child.metadata?.native_subagent !== true) {
      throw new Error('native subagent event has no matching observed parent and child');
    }
    let root = this.getAgent(parentId);
    const ancestors = new Set();
    while (root?.metadata?.native_subagent && root.parent_agent_id && !ancestors.has(root.id)) {
      ancestors.add(root.id);
      root = this.getAgent(root.parent_agent_id);
    }
    const owner = root?.metadata?.spawn_daemon_key || (root && this.getAgentDaemonRoute(root.id)?.daemon_key);
    if (!daemonKey || owner !== daemonKey) throw new Error(`native subagent event for ${parentId} from ${daemonKey} has recorded daemon ${owner || '(none)'}`);
    const taskId = `native:subagent:${childId}`;
    const key = crypto.createHash('sha256').update(JSON.stringify([harness, session, record, kind, childId])).digest('hex');
    const from = direction === 'to_child' ? parentId : childId;
    const to = direction === 'to_child' ? childId : parentId;
    const spawn = kind === 'spawn';
    let task, event;
    this.db.transaction(() => {
      const existing = this.getTask(taskId);
      if ((spawn && existing) || this.db.prepare(`SELECT 1 FROM events WHERE task_id = ?
          AND json_extract(metadata, '$.client_operation_id') = ?`).get(taskId, key)) return;
      let title;
      if (spawn) {
        title = subject || text.split('\n')[0].slice(0, 160);
        const returned = this.db.prepare(`SELECT timestamp FROM events WHERE task_id = ?
          AND json_extract(metadata, '$.native_kind') = 'return' ORDER BY timestamp LIMIT 1`).get(taskId);
        task = { id: taskId, agent: childId, description: title, message: text,
          delegated_by: parentId, delegated_at: timestamp, acknowledged: true,
          status: returned ? 'done' : 'working', completed_at: returned?.timestamp,
          metadata: { native: true, native_system: harness } };
      } else if (kind === 'return' && existing?.status === 'working') {
        task = { ...existing, completed_at: timestamp, status: 'done' };
      }
      if (task) this._writeTask(task);
      const metadata = { via: 'native-subagent', native_kind: kind, native_system: harness,
        client_operation_id: key, addressed_to: [to], ...(spawn ? { message: text } : {}) };
      const type = spawn ? 'delegate' : completionOnly ? 'task_done' : 'chat';
      const eventText = title || text || 'Native subagent completed its turn';
      const agentId = completionOnly ? childId : null;
      const result = this._insertEvent.run(type, timestamp, from, eventText, JSON.stringify(metadata), taskId, agentId);
      const id = result.lastInsertRowid;
      this._insertRecipient.run(id, to, timestamp, 1);
      this._updateAgentLastActive.run(timestamp, timestamp, JSON.stringify([from]));
      event = { id: Number(id), type, from_id: from, recipients: [to], metadata, timestamp,
        text: eventText, task_id: taskId, agent_id: agentId, read: true };
    })();
    if (task) {
      this._queueTaskDocChange({ type: 'update', task, actor: from });
      this._queueTaskDelta({ type: 'upsert', task: this.getTask(taskId) });
    }
    if (event) this._notifyEvent(event);
    return { taskChanged: Boolean(task), eventId: event?.id || null };
  }

  // Reverse a specific mistaken closure without replacing the task, changing
  // its owner, deleting history, or notifying/waking that owner. The comparison
  // and audit event commit on the existing store worker in one transaction.
  restoreTaskClosures(entries, { closedBy, closeReason, actorId, reason, dryRun = false } = {}) {
    if (!Array.isArray(entries) || !entries.length || entries.length > 100) throw new Error('provide 1–100 restoration entries');
    if (!closedBy || !closeReason || !actorId || !reason) throw new Error('closure identity, actor and restoration reason are required');
    if (new Set(entries.map(entry => entry?.id)).size !== entries.length) throw new Error('duplicate task IDs');
    for (const entry of entries) {
      if (!entry?.id || !entry.owner || !/^[a-f0-9]{64}$/.test(entry.expectedDigest || '')) throw new Error('entry requires id, owner and expectedDigest');
      if (!['pending', 'blocked', 'working', 'idle', 'rejected'].includes(entry.previous?.status)) throw new Error('previous status must be open');
      if (entry.previous.completed_at != null) throw new Error('previous open task must not be completed');
      if (entry.previous.metadata != null && (typeof entry.previous.metadata !== 'object' || Array.isArray(entry.previous.metadata))) throw new Error('previous metadata must be an object or null');
    }
    const events = [];
    const restoredTasks = [];
    const result = this.db.transaction(() => {
      const restored = [];
      const skipped = [];
      const update = this.db.prepare('UPDATE tasks SET status = ?, completed_at = ?, metadata = ?, updated_at = ? WHERE id = ?');
      for (const entry of entries) {
        const current = this.getTask(entry.id);
        if (!current || current.status !== 'done' || current.agent !== entry.owner ||
            current.metadata?.closed_by !== closedBy || current.metadata?.close_reason !== closeReason ||
            taskStateDigest(current) !== entry.expectedDigest) {
          skipped.push({ task_id: entry.id, reason: 'current task differs from the specified closure' });
          continue;
        }
        const timestamp = new Date().toISOString();
        if (!dryRun) {
          update.run(entry.previous.status, null, entry.previous.metadata == null ? null : JSON.stringify(entry.previous.metadata), timestamp, entry.id);
          events.push(this._insertTaskStateEvent({
            taskId: entry.id, agentId: current.agent, actorId, status: entry.previous.status, reason, timestamp,
            detail: { operation: 'restore-closure', previous_status: 'done', reversed_closure: { closed_by: closedBy, close_reason: closeReason, completed_at: current.completed_at, expected_digest: entry.expectedDigest } },
          }));
          restoredTasks.push(this.getTask(entry.id));
        }
        restored.push({ task_id: entry.id, agent: current.agent, status: entry.previous.status });
      }
      return { restored, skipped, dry_run: !!dryRun };
    })();
    // Queue only after commit: a failed audit insert must not advertise a
    // restoration that rolled back. No delegate/chat/unread/wake operation.
    for (const task of restoredTasks) {
      this._queueTaskDocChange({ type: 'update', task, actor: actorId });
      this._queueTaskDelta({ type: 'upsert', task });
    }
    for (const event of events) this._notifyEvent(event);
    return result;
  }

  getTask(id) {
    const row = this._getTask.get(id);
    return row ? this._hydrateTask(row) : null;
  }

  getTaskByAgent(agentId) {
    const rows = this.getActiveTasksByAgent(agentId);
    return rows.length > 0 ? rows[0] : null;
  }

  getActiveTasksByAgent(agentId) {
    const rows = this._getActiveTasksByAgent.all(agentId).map(r => this._hydrateTask(r));
    return rows.sort((a, b) => {
      const an = a.metadata?.native ? 1 : 0;
      const bn = b.metadata?.native ? 1 : 0;
      if (an !== bn) return bn - an;
      return (Date.parse(b.delegated_at || '') || 0) - (Date.parse(a.delegated_at || '') || 0);
    });
  }

  getActiveTasksByAgentLimited(agentId, limit = 20) {
    const n = Math.max(1, Math.min(Number.parseInt(String(limit), 10) || 20, 100));
    const rows = this._getActiveTasksByAgentLimited.all(agentId, n).map(r => this._hydrateTask(r));
    return rows.sort((a, b) => {
      const an = a.metadata?.native ? 1 : 0;
      const bn = b.metadata?.native ? 1 : 0;
      if (an !== bn) return bn - an;
      return (Date.parse(b.delegated_at || '') || 0) - (Date.parse(a.delegated_at || '') || 0);
    });
  }

  getActiveTaskCountByAgent(agentId) {
    return this._getActiveTaskCountByAgent.get(agentId).c;
  }

  getActiveTasks() {
    return this._getAllActiveTasks.all().map(r => this._hydrateTask(r));
  }

  getActiveTaskCount() {
    return this._getActiveTaskCount.get().c;
  }

  getActiveTasksPage({ limit = 100, cursor = null } = {}) {
    const size = Math.max(1, Math.min(Number(limit) || 100, 200));
    let boundary = { delegatedAt: '9999-12-31T23:59:59.999Z', id: '\uffff' };
    if (cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
        if (typeof decoded.delegatedAt !== 'string' || typeof decoded.id !== 'string') throw new Error('bad cursor');
        boundary = decoded;
      } catch {
        const error = new Error('invalid tasks cursor');
        error.code = 'INVALID_CURSOR';
        throw error;
      }
    }
    const rows = this._getActiveTasksPage.all({ ...boundary, limit: size + 1 });
    const hasMore = rows.length > size;
    const tasks = rows.slice(0, size).map(r => this._hydrateTask(r));
    const tail = tasks[tasks.length - 1];
    const nextCursor = hasMore && tail
      ? Buffer.from(JSON.stringify({ delegatedAt: tail.delegated_at || '', id: tail.id })).toString('base64url')
      : null;
    return { tasks, nextCursor };
  }

  getAllTasks() {
    return this._getAllTasks.all().map(r => this._hydrateTask(r));
  }

  _queueTaskDelta(change) {
    if (!change || !this._taskChanges) return;
    if (this._taskChanges.length >= this._maxQueuedTaskChanges) {
      this._taskChangesOverflow = true;
      return;
    }
    this._taskChanges.push(change);
  }

  consumeTaskChanges() {
    const changes = this._taskChanges || [];
    const overflow = !!this._taskChangesOverflow;
    this._taskChanges = [];
    this._taskChangesOverflow = false;
    const changed = [];
    const removed = [];
    for (const change of changes) {
      if (change.type === 'remove') removed.push(change.taskId);
      else if (change.type === 'upsert' && change.task) changed.push(change.task);
    }
    return { changed, removed, overflow };
  }

  getTaskDeliveryState(taskOrId, { recipientExposed = false } = {}) {
    const task = typeof taskOrId === 'string' ? this.getTask(taskOrId) : taskOrId;
    if (!task) return null;
    const eventRow = this._getDelegateEventForTask.get(task.id);
    const event = eventRow
      ? { ...eventRow, metadata: eventRow.metadata ? JSON.parse(eventRow.metadata) : null }
      : null;
    const unread = event ? this._getUnreadForEvent.get(event.id, task.agent) : null;
    const read = unread ? !!unread.read : false;
    const hasUnread = !!unread;
    return {
      task,
      event,
      unread,
      unreadPending: hasUnread && !read,
      exposed: !!recipientExposed || read || (event ? !hasUnread : false),
    };
  }

  getEventsForTask(taskId, limit = 200) {
    return FleetStore.hydrateEvents(this._getEventsForTask.all(taskId, Math.min(Math.max(limit, 1), 500)));
  }

  // Read the same canonical events as local history, using IDs so equal
  // timestamps cannot lose rows between pages. No receipt or heartbeat writes.
  getFleetEventsPage({ agent = null, taskId = null, beforeId = Number.MAX_SAFE_INTEGER, limit = 51, types = null } = {}) {
    const size = Math.max(1, Math.min(Number(limit) || 51, 101));
    if ((!agent && !taskId) || (agent && taskId) || !Number.isSafeInteger(beforeId) || beforeId < 1) throw new Error('Invalid fleet event page');
    const typeSql = types?.length ? ` AND events.type IN (${types.map(() => '?').join(',')})` : '';
    // Select IDs within the requested identity before hydrating text/recipients.
    // On the live store, SQLite chose the global (type,id) index for an owner
    // with no activity, spending 95 seconds proving that there were zero rows.
    // Pin existing identity indexes; CROSS JOIN keeps the received branch
    // driven by that recipient rather than by every event of the selected type.
    const branches = agent ? [
      ['SELECT id FROM events INDEXED BY idx_events_from WHERE from_id = ? AND id < ?', agent],
      ['SELECT events.id FROM recipients r INDEXED BY idx_recipients_agent_ts CROSS JOIN events ON events.id = r.event_id WHERE r.agent_id = ? AND events.id < ?', agent],
      ['SELECT id FROM events INDEXED BY idx_events_agent WHERE agent_id = ? AND id < ?', agent],
    ] : [
      ['SELECT id FROM events INDEXED BY idx_events_task WHERE task_id = ? AND id < ?', taskId],
    ];
    const ids = [...new Set(branches.flatMap(([sql, identity]) => this.db.prepare(
      `${sql}${typeSql} ORDER BY events.id DESC LIMIT ?`
    ).all(identity, beforeId, ...(types || []), size).map(row => row.id)))].sort((a, b) => b - a).slice(0, size);
    if (!ids.length) return [];
    return FleetStore.hydrateEvents(this.db.prepare(
      `SELECT ${this._EVT} FROM events WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id DESC`
    ).all(...ids));
  }

  /**
   * Source-file edits recorded for one project in a time window, oldest first.
   *
   * `sinceMs` is exclusive and `untilMs` inclusive, matching the build range
   * this is joined against: an edit at the instant of the earlier build belongs
   * to that build, not to the interval after it.
   *
   * A row only appears here if the daemon could resolve the edited path to a
   * bound project source file. An edit it could not resolve is absent, and an
   * absent row means the build shows no author -- which is the honest answer,
   * and the reason this does not guess from a bare file path.
   */
  listSourceEditActivity({ project, sinceMs, untilMs, limit = 500 }) {
    if (!project || !Number.isFinite(sinceMs) || !Number.isFinite(untilMs)) return [];
    return FleetStore.hydrateEvents(this._listSourceEditActivity.all(
      new Date(sinceMs).toISOString(),
      new Date(untilMs).toISOString(),
      project,
      Math.min(Math.max(limit, 1), 2000),
    ));
  }

  retractTask(taskOrId, { recipientExposed = false, retractedBy = null } = {}) {
    const state = this.getTaskDeliveryState(taskOrId, { recipientExposed });
    if (!state) return null;
    const { task, event, unreadPending, exposed } = state;
    const retractedAt = new Date().toISOString();

    if (!exposed) {
      if (event && unreadPending) this._clearUnreadForEvent.run(event.id, task.agent);
      if (event) {
        this.updateEventMetadata(event.id, {
          retracted: true,
          retracted_at: retractedAt,
          retracted_by: retractedBy,
          retracted_before_delivery: true,
        });
      }
      this.upsertTask({
        ...task,
        status: 'retracted',
        completed_at: task.completed_at || retractedAt,
        metadata: {
          ...(task.metadata || {}),
          retracted: true,
          retracted_at: retractedAt,
          retracted_by: retractedBy,
          retracted_before_delivery: true,
        },
      });
      return {
        task_id: task.id,
        mode: 'retracted_unread',
        event_id: event?.id || null,
        unread_removed: !!(event && unreadPending),
        exposed: false,
      };
    }

    const metadata = {
      ...(task.metadata || {}),
      retracted: true,
      retracted_at: retractedAt,
      retracted_by: retractedBy,
      retracted_after_delivery: true,
    };
    this.upsertTask({
      ...task,
      status: 'retracted',
      completed_at: task.completed_at || retractedAt,
      metadata,
    });
    // The delivered-then-retracted case. The recipient has already seen the task,
    // so this transition is one a reader will ask about later, and `upsertTask`
    // records nothing on its own.
    const insertedRetract = this._insertTaskStateEvent({
      taskId: task.id,
      agentId: task.agent,
      actorId: retractedBy || null,
      status: 'retracted',
      reason: 'retracted after delivery',
      detail: { retracted: true, retracted_by: retractedBy || null, retracted_at: retractedAt, retracted_after_delivery: true },
      timestamp: retractedAt,
    });
    if (insertedRetract) this._notifyEvent(insertedRetract);
    if (event) {
      this.updateEventMetadata(event.id, {
        retracted: true,
        retracted_at: retractedAt,
        retracted_by: retractedBy,
        retracted_after_delivery: true,
      });
    }
    return {
      task_id: task.id,
      mode: 'marked_retracted',
      event_id: event?.id || null,
      unread_removed: false,
      exposed: true,
    };
  }

  /**
   * Administratively close a task that nobody is going to do, recording WHY on
   * the row itself.
   *
   * Distinct from retractTask(): a retract un-sends a task the recipient never
   * saw. A retire is for a task that was delivered and has simply outlived its
   * agent. Neither removes the row — both mark it 'retracted' and record why, so
   * a close is auditable afterwards. A retire additionally writes no report
   * document, sends no chat, and wakes nobody.
   *
   * The unread delegate row is cleared too: leaving it behind would keep the
   * item in the agent's inbox forever.
   */
  retireTask(taskOrId, { reason, retiredBy = null, at = new Date().toISOString() } = {}) {
    if (!reason) throw new Error('retireTask requires a reason');
    const task = typeof taskOrId === 'string' ? this.getTask(taskOrId) : taskOrId;
    if (!task) return null;
    if (task.status === 'done' || task.status === 'retracted') return null;

    const state = this.getTaskDeliveryState(task);
    const event = state?.event || null;
    let inserted = null;
    this.db.transaction(() => {
      if (event && state.unread) this._clearUnreadForEvent.run(event.id, task.agent);
      this.upsertTask({
        ...task,
        status: 'retracted',
        completed_at: task.completed_at || at,
        metadata: {
          ...(task.metadata || {}),
          retired: { reason, by: retiredBy, at },
        },
      });
      // In the transaction with the row: a retire that commits is a retire that
      // is recorded. This is the path an agent's death takes
      // (retireTasksForGoneAgent), and `reason` is the only place the why exists.
      inserted = this._insertTaskStateEvent({
        taskId: task.id,
        agentId: task.agent,
        actorId: retiredBy || null,
        status: 'retracted',
        reason,
        detail: { retired: true, retired_by: retiredBy || null, retired_at: at },
        timestamp: at,
      });
    })();
    if (inserted) this._notifyEvent(inserted);

    return { task_id: task.id, agent: task.agent, reason, retired_by: retiredBy, retired_at: at };
  }

  /**
   * Retire many tasks as ONE transaction.
   *
   * better-sqlite3 is synchronous, so a bulk retire blocks the server's event
   * loop for its whole duration — the same shape as the task-doc materializer's
   * old synchronous git wait that Skip felt as the app locking up. Measured on
   * this store: 500 retires cost 1113ms as individual transactions and 354ms as
   * one (3.1x), because the per-task version pays 500 commits instead of one.
   *
   * Callers should still send modest batches: one transaction makes each write
   * cheaper, it does not yield between them.
   */
  retireTasks(ids, { reason, retiredBy = null } = {}) {
    if (!reason) throw new Error('retireTasks requires a reason');
    const retired = [];
    const skipped = [];
    const at = new Date().toISOString();
    this.db.transaction(() => {
      for (const id of ids) {
        const task = this.getTask(id);
        if (!task) { skipped.push({ task_id: id, why: 'not found' }); continue; }
        if (task.status === 'done' || task.status === 'retracted') {
          skipped.push({ task_id: id, why: `already ${task.status}` });
          continue;
        }
        const result = this.retireTask(task, { reason, retiredBy, at });
        if (result) retired.push(result);
        else skipped.push({ task_id: id, why: 'not retirable' });
      }
    })();
    return { retired, skipped };
  }

  _hydrateTask(row) {
    return {
      ...row,
      blockedBy: row.blocked_by ? JSON.parse(row.blocked_by) : undefined,
      success_criteria: row.success_criteria ? JSON.parse(row.success_criteria) : undefined,
      acknowledged: !!row.acknowledged,
      reported: !!row.reported,
      synthetic: !!row.synthetic,
      metadata: row.metadata ? JSON.parse(row.metadata) : null,
    };
  }

  _queueTaskDocChange(change) {
    this._taskDocMaterializer?.queue(change);
  }

  flushTaskDocs() {
    return this._taskDocMaterializer?.flushNow();
  }

  // ---- Shared doc management ----

  upsertSharedDoc(doc) {
    const now = new Date().toISOString();
    this._upsertSharedDoc.run(
      doc.doc,
      doc.path || null,
      doc.title || null,
      doc.agent || null,
      doc.ephemeral ? 1 : 0,
      doc.shared_at || now,
      doc.updated_at || now
    );
  }

  // Rows as stored, with `ephemeral` still 0/1. The hydrator that turned it
  // into a boolean was only ever reachable from here, and both live readers
  // (the shared-docs-get socket verb and GET /api/shared-docs) put these rows
  // straight on the wire — hydrating would change a client-visible payload
  // from 0/1 to false/true, which nobody asked for.
  getSharedDocs() {
    return this._getAllSharedDocs.all();
  }

  getSharedDoc(name) {
    return this._getSharedDoc.get(name) || null;
  }

  // ---- Wiretap management ----

  addWiretap(agentId, filter, types) {
    // Filter is a string EXPRESSION (same grammar as chat/roster), with
    // directional `to:`/`from:` leaf prefixes — see evalExprDirectional.
    // parseFilter throws on malformed input so a typo'd tap fails loud.
    if (typeof filter !== 'string' || !filter.trim()) throw new Error('filter must be a non-empty string expression');
    parseFilter(filter); // validate — throws "filter parse error: …" on bad syntax
    if (types != null && !Array.isArray(types)) throw new Error('types must be an array');
    const validTypes = types && types.length > 0 ? types : null;
    const info = this._addWiretap.run(agentId, JSON.stringify(filter), validTypes ? JSON.stringify(validTypes) : null);
    this._wiretapCache = null;
    this._resolvableWiretapCache = null;
    this._resolvableSubscriptionWiretapCache = null;
    return { id: info.lastInsertRowid, agent_id: agentId, filter, types: validTypes };
  }

  getWiretaps() {
    if (!this._wiretapCache) {
      this._wiretapCache = this._getWiretaps.all().map(r => this._hydrateWiretap(r));
    }
    return this._wiretapCache;
  }

  getWiretapsByAgent(agentId) {
    return this._getWiretapsByAgent.all(agentId).map(r => this._hydrateWiretap(r));
  }

  // Named for what they do. A wiretap that has been ended stops matching --
  // every read is live-only -- and its filter stays readable, which a delete
  // could not give: the filter expression has no other copy anywhere.
  endWiretap(id, at = new Date().toISOString()) {
    const ended = this._endWiretap.run(at, id).changes > 0;
    if (ended) {
      this._wiretapCache = null;
      this._resolvableWiretapCache = null;
      this._resolvableSubscriptionWiretapCache = null;
    }
    return ended;
  }

  endWiretapsByAgent(agentId, at = new Date().toISOString()) {
    const ended = this._endWiretapsByAgent.run(at, agentId).changes > 0;
    if (ended) {
      this._wiretapCache = null;
      this._resolvableWiretapCache = null;
      this._resolvableSubscriptionWiretapCache = null;
    }
    return ended;
  }

  addSubscription({ owner, query, notificationPolicy, createdBy, adapter, adapterId = null, mandatory = false }) {
    const info = this._addSubscription.run(owner, query, notificationPolicy, new Date().toISOString(), createdBy, adapter, adapterId, mandatory ? 1 : 0);
    this._resolvableSubscriptionWiretapCache = null;
    return this.getSubscription(info.lastInsertRowid);
  }

  // Subscribe an agent to a query it does not already hold. Creation calls this,
  // and it is idempotent on (owner, query) so a retried mint cannot accumulate
  // duplicate rows.
  //
  // It deliberately does NOT reconcile. Only creation writes, so an agent that
  // unsubscribes stays unsubscribed through every later wake and re-register.
  // What must never happen is a background sweep re-adding it, which would
  // override a deliberate removal without anyone asking. Skip, 8/1, relayed by
  // chief-3: "if someone wants to, like, have their agents be completely
  // unaddressable, that's their fucking choice."
  ensureSubscription({ owner, query, notificationPolicy = 'immediate', createdBy = null, mandatory = false, adapter = 'subscription' }) {
    if (!owner || !query) return null;
    const existing = this._getSubscriptionsByOwner.all(owner).find(row => row.query === query);
    if (existing) return existing;
    return this.addSubscription({
      owner,
      query,
      notificationPolicy,
      createdBy: createdBy || owner,
      adapter,
      adapterId: null,
      mandatory,
    });
  }

  getSubscription(subscriptionId) {
    return this._getSubscription.get(subscriptionId) || null;
  }

  getSubscriptionsByOwner(owner) {
    return this._getSubscriptionsByOwner.all(owner);
  }

  getSubscriptionsByAdapter(adapter) {
    return this._getSubscriptionsByAdapter.all(adapter);
  }

  // Subscriptions for a set of agents, grouped by owner. The agents panel shows
  // an agent's subscriptions in its expanded row and holds a page of agents at a
  // time, so it reads them the way it already reads their tasks — one query for
  // the agents in hand, not one per agent across the store worker boundary.
  getSubscriptionsByOwners(owners) {
    if (!owners?.length) return {};
    const placeholders = owners.map(() => '?').join(',');
    const rows = this.db.prepare(
      `SELECT subscription_id, owner, query, notification_policy FROM subscriptions WHERE owner IN (${placeholders}) AND ended_at IS NULL ORDER BY subscription_id`,
    ).all(...owners);
    const byOwner = {};
    for (const row of rows) (byOwner[row.owner] ||= []).push(row);
    return byOwner;
  }

  // The remedy the mandatory-row trigger has always named and nothing
  // implemented. `trg_subscriptions_mandatory_undeletable` refuses a delete with
  // "set its policy to hold instead", and there was no way to set a policy at
  // all — `subscribe` inserts, `unsubscribe` ends the row, and nothing in
  // between. So a mandatory `to:me` was not merely undeletable, it was
  // unchangeable, and an agent asked to stop notifying on everyone else's mail
  // could do neither half.
  setSubscriptionPolicy(subscriptionId, notificationPolicy) {
    const changed = this.db
      .prepare('UPDATE subscriptions SET notification_policy = ? WHERE subscription_id = ?')
      .run(notificationPolicy, subscriptionId).changes > 0;
    if (changed) this._bustSubscriptionTapCache();
    return changed ? this.getSubscription(subscriptionId) : null;
  }

  // Ending is idempotent by construction: the UPDATE carries `ended_at IS NULL`,
  // so a second unsubscribe changes nothing and reports false rather than
  // overwriting the moment the first one recorded.
  endSubscription(subscriptionId, at = new Date().toISOString()) {
    const ended = this._endSubscription.run(at, subscriptionId).changes > 0;
    if (ended) this._resolvableSubscriptionWiretapCache = null;
    return ended;
  }

  // Resolve wiretap matches: given a sender and recipient, return agent IDs that should be CC'd
  // Filter is a string expression with directional `to:`/`from:` prefixes:
  // "to:skip & from:math" fires on a message TO skip FROM math.
  // TODO(delete): dead path. Nothing calls this. The server resolves delivery
  // through resolveSubscriptionDeliveries, in both chat paths. Delete this
  // method, the wiretaps table, its prepared statements, addWiretap/getWiretaps/
  // getWiretapsByAgent/endWiretap/endWiretapsByAgent, and their manifest entries.
  // Keep `wiretap_cc` and isWiretapTarget: that is the delivery concept, driven
  // by subscriptions, and is unrelated to this table.
  resolveWiretaps(senderId, recipientId, eventType) {
    if (!this._resolvableWiretapCache) {
      this._resolvableWiretapCache = this._getResolvableWiretaps.all().map(r => this._hydrateWiretap(r));
    }
    const taps = this._resolvableWiretapCache;
    if (taps.length === 0) return [];
    const matched = new Set();

    // Only the sender's and recipient's labels matter here. Look those two up
    // directly (indexed single-row) instead of hydrating ALL agents — this runs
    // on the main thread on EVERY event, and getAllAgents() over ~1300 agents
    // was ~230ms/event, the dominant per-event main-loop stall.
    const senderLabels = this._agentLabelsById(senderId);
    const recipientLabels = this._agentLabelsById(recipientId);

    for (const tap of taps) {
      if (tap.agent_id === senderId || tap.agent_id === recipientId) continue;
      // Type filter: if wiretap specifies types, skip events that don't match
      if (tap.types && tap.types.length > 0 && eventType && !tap.types.includes(eventType)) continue;
      if (!tap._ast) continue; // unparseable filter (logged at hydrate) — never match-all
      // Directional expression: matches per to:/from: leaf semantics.
      //
      // Only a `my_labels` filter ever reads the subscriber's labels, and
      // producing them means a full getAgent() + _hydrateAgent() — a whole agent
      // record loaded to read a label. Doing that per tap, per event, made this
      // the single largest CPU cost on the server (39% of busy time on live,
      // with ~2000 taps), and it grew with the number of agents that merely
      // exist. `_needsSubscriberLabels` is precomputed once when the tap is
      // hydrated, so filters that don't reference `my_labels` — effectively all
      // of them — now cost no agent load at all.
      const subscriberLabels = tap._needsSubscriberLabels ? this._agentLabelsById(tap.agent_id) : [];
      const matches = evalExprDirectional(tap._ast, { fromLabels: senderLabels, toLabels: recipientLabels, subscriberLabels, subscriberIdentity: this._agentIdentityById(tap.agent_id) });
      if (matches) matched.add(tap.agent_id);
    }
    return [...matched];
  }

  // Every delivery for this (sender, recipient, event) — the addressee's own,
  // and every observer's. All of them are subscriptions; none of them is a
  // special case decided here.
  //
  // There is deliberately no floor. An agent is notified because a subscription
  // it holds matched, and it holds one because it was given one at mint. An agent
  // with no subscriptions receives nothing, which is the property Skip named on
  // 7/31 at 05:38 EDT — "if no agent has any subscriptions, no agent would [get]
  // any fucking message if this were implemented correctly" — and unsubscribing yourself
  // into silence is allowed: "if someone wants to, like, have their agents be
  // completely unaddressable, that's their fucking choice."
  //
  // What must never happen is silence nobody chose. That is guarded where it
  // actually arises — a login that cannot read its config is loud — not by a
  // floor here that would make the whole mechanism unfalsifiable.
  // `addressAst` is the expression the sender wrote. It has always been passed
  // by the caller and never accepted here — four arguments handed over, three in
  // the signature — so every subscription was matched against the recipient's own
  // labels instead of against the address. That is the inside-out part: `to:X`
  // answered "does this recipient carry X" rather than "was this addressed to X",
  // so a broadcast to `awake` fired an awake agent's personal-mail subscription
  // exactly as hard as its group one.
  // TODO(scale): this is linear in every live subscription, on the main thread,
  // for every event — and `_bustSubscriptionTapCache()` nulls the cache on every
  // markDead, label change and subscription edit, so it also REBUILDS all of them
  // from SQLite, copying eleven fields per row.
  //
  // Where it deteriorates, measured on live 2026-09-12: 130,380 live
  // subscriptions against 61,302 agents and 3,726,254 events. The comments in
  // resolveWiretaps below record the same shape being tuned at ~1,300 agents and
  // again at ~2,000 taps. Sustained event-loop lag of 23–26ms with 250ms peaks,
  // and requests timing out at 15s, were measured at this size.
  //
  // The fix is to stop scanning. A filter is directional — `to:X & from:Y` — so
  // index taps by the atoms they can match, agent id or label, and look up only
  // the candidates for this sender and recipient. Their label sets are already
  // fetched by indexed single-row reads. That makes the per-event cost
  // proportional to the taps that actually reference these two agents rather
  // than to every subscription that exists.
  resolveSubscriptionDeliveries(senderId, recipientId, eventType, addressAst = null, { selfCompletionOwner = null } = {}) {
    const recipientIds = Array.isArray(recipientId) ? recipientId : [recipientId].filter(Boolean);
    const directRecipients = new Set(recipientIds);
    if (!this._resolvableSubscriptionWiretapCache) {
      this._resolvableSubscriptionWiretapCache = this._getResolvableSubscriptionWiretaps.all().map(r => {
        const tap = this._hydrateWiretap(r)
        tap.subscription_id = r.subscription_id
        tap.owner = r.owner
        tap.query = r.query
        tap.notification_policy = r.notification_policy
        tap.created_by = r.created_by
        tap.adapter = r.adapter
        tap.adapter_id = r.adapter_id
        tap.subscription_created_at = r.subscription_created_at
        return tap
      });
    }
    const taps = this._resolvableSubscriptionWiretapCache;
    const matched = [];
    if (taps.length === 0) return matched;
    const senderLabels = this._agentLabelsById(senderId);
    // Every recipient's labels, not just a lone one's. This read `recipientIds
    // .length === 1 ? labels : []`, and the empty branch silently disabled
    // exactly one operator: `<>` is the only thing that reads this set --
    // everything else reads `to`, which falls back to the envelope (see
    // evalExprDirectional). So a message with two recipients made `<>` match
    // nothing, indistinguishably from a genuine non-match, while `to:me` on the
    // same seat kept delivering. It varies with the traffic rather than the
    // subscriber, which is why identical queries behaved differently and why it
    // hit advocates hardest: watching traffic between other parties is
    // multi-recipient by nature.
    //
    // The union is what `<>` means -- "are these two the participants" -- and it
    // cannot over-match, because an agent absent from every recipient's labels
    // is still absent from their union. Computed once per event, outside the tap
    // loop, so the cost is one registry lookup per recipient and not per
    // subscription.
    const recipientLabels = recipientIds.flatMap(id => this._agentLabelsById(id));
    // Computed once per event rather than per subscription — this runs on the
    // main thread for every chat, and there can be thousands of taps.
    const envelope = addressAst ? addressTerms(addressAst) : null;

    for (const tap of taps) {
      // Ordinary outgoing mail never notifies its sender. A server-originated
      // own mailbox completion may evaluate the sole owner's REAL policy;
      // this option creates no subscription or notification floor.
      if (tap.owner === senderId && !(selfCompletionOwner === senderId
        && directRecipients.size === 1 && directRecipients.has(senderId))) continue;
      if (tap.types && tap.types.length > 0 && eventType && !tap.types.includes(eventType)) continue;
      if (!tap._ast) continue;
      // `my_labels` means "the labels of mine that THIS message was addressed
      // to" — so it is empty unless the subscriber is in the addressed set.
      //
      // This is the any-vs-all bug, and it is the bottom of the whole chain.
      // Binding `my_labels` to the subscriber's labels unconditionally made the
      // test "does the addressee share a label with me", so any two awake agents
      // matched each other and one default subscription per agent became a
      // fleet-wide wiretap. Someone hit that, wrote it down as "status labels
      // such as `awake` ... turned the old `to:my_labels` default into a wiretap
      // for unrelated traffic", and abandoned the specified default on it. The
      // diagnosis was wrong: `awake` was never the problem.
      //
      // Skip's correction states both halves. "Receive messages that go to
      // fucking awake agents, that's reasonable. That doesn't mean receive
      // messages that go to ANY awake agent. It means receive messages that go
      // to ALL awake agents." Membership, not intersection: a message to `awake`
      // addresses the set of awake agents and I am in it, so I get it; a message
      // to one named agent does not address me, and sharing `awake` with that
      // agent is irrelevant.
      //
      // This loop runs once per resolved recipient, and the recipient set IS the
      // evaluation of the address expression. So the subscriber is in the
      // addressed set exactly when it is this iteration's recipient — no need to
      // re-evaluate the expression, and nothing new to plumb through. The
      // grammar is untouched: `my_labels` still means the subscriber's labels,
      // and a hand-written subscription using it means what it always meant.
      const subscriberLabels = tap._needsSubscriberLabels ? this._agentLabelsById(tap.owner) : [];
      const subscriberIdentity = this._agentIdentityById(tap.owner);
      if (!evalExprDirectional(tap._ast, { fromLabels: senderLabels, toLabels: recipientLabels, subscriberLabels, subscriberIdentity, envelope })) continue;
      // The recipient's own matching subscription IS its delivery. There is no
      // longer a floor beside it promising something different, so `direct` is
      // just "this match is the addressee's own", which is what decides the
      // stored recipient_delivery and the sender's receipt.
      matched.push({
        recipient: tap.owner,
        subscription_id: tap.subscription_id,
        query: tap.query,
        notification_policy: tap.notification_policy,
        origin: 'held',
        direct: directRecipients.has(tap.owner),
      });
    }
    return matched;
  }

  // Reads the in-memory agent registry, not the database. `resolveChatRecipients`
  // right above already resolves entirely against these indexes; this path sat
  // next to it and went to SQLite per tap instead — a full getAgent() +
  // _hydrateAgent() per subscription per event. The registry holds fully
  // hydrated agents (alive and dead) and is kept current by _syncAgentRegistry
  // on every agent change, so this adds no second invalidation path: it uses the
  // one that already exists.
  // Just the two strings that ARE this agent — its id and its friendly name.
  // `me` resolves against these rather than the full label set, which also holds
  // groups and status and would make `to:me` match a message sent to a crowd.
  _agentIdentityById(agentId) {
    if (!agentId) return [];
    this._ensureAgentRegistryLoaded();
    // Cold registry loading selects roster rows, which exclude reserved shells.
    // Their held subscriptions still match both their id and their name.
    const agent = this._agentRegistry.get(agentId) || this._getAgent.get(agentId);
    return [agentId, agent?.friendly_name].filter(Boolean);
  }

  _agentLabelsById(agentId) {
    if (!agentId) return [];
    this._ensureAgentRegistryLoaded();
    const agent = this._agentRegistry.get(agentId);
    if (!agent) return [agentId];
    return labelsForAgent(agent);
  }


  _hydrateWiretap(row) {
    const filter = JSON.parse(row.filter); // stored as a JSON-encoded string expression
    // Precompute the AST once here (getWiretaps runs on every event); a row that
    // somehow fails to parse is logged and left with _ast=null so matchers skip
    // it rather than crashing event routing or matching everything.
    let ast = null;
    try { ast = parseFilter(filter); }
    catch (e) { console.warn(`[fleet-store] wiretap #${row.id} has unparseable filter ${JSON.stringify(filter)}: ${e.message}`); }
    const tap = { ...row, filter, types: row.types ? JSON.parse(row.types) : null };
    // _ast is an internal compiled form — non-enumerable so it never leaks into
    // JSON responses (GET /api/wiretaps, wiretap-list) but stays usable by matchers.
    Object.defineProperty(tap, '_ast', { value: ast, enumerable: false });
    // Precomputed with the AST for the same reason: resolveWiretaps consults it
    // per tap on every event and must not re-walk the tree to find out.
    Object.defineProperty(tap, '_needsSubscriberLabels', { value: astReadsSubscriberLabels(ast), enumerable: false });
    return tap;
  }

  // ---- QA system ----

  // ---- Fleet prefs (per user/fleet ID) ----

  // A project rename's rows here (project-rename-references.mjs): current
  // project labels, `doc:` subscriptions, shared documents, project-keyed
  // preferences. History is left as written.
  // doc-history.db sits beside this store (doc-history-store.mjs), written by
  // the search process; its rows are renamed here, on their own connection.
  renameProjectReferences(from, to) {
    const fleet = renameFleetReferences(this.db, from, to)
    let docHistory = 0
    const historyPath = this.dbPath && docHistoryDbPath(this.dbPath)
    if (historyPath && fs.existsSync(historyPath)) {
      const history = new Database(historyPath)
      try { history.pragma('busy_timeout = 5000'); docHistory = renameDocHistory(history, from, to) } finally { history.close() }
    }
    return { fleet, docHistory }
  }

  setFleetPref(userId, key, value) {
    this.db.prepare('INSERT OR REPLACE INTO fleet_prefs (user_id, key, value) VALUES (?, ?, ?)').run(userId, key, JSON.stringify(value));
  }

  getFleetPref(userId, key) {
    const row = this.db.prepare('SELECT value FROM fleet_prefs WHERE user_id = ? AND key = ?').get(userId, key);
    return row ? JSON.parse(row.value) : undefined;
  }

  getAllFleetPrefs(userId) {
    const rows = this.db.prepare('SELECT key, value FROM fleet_prefs WHERE user_id = ?').all(userId);
    const out = {};
    for (const r of rows) out[r.key] = JSON.parse(r.value);
    return out;
  }

  setQaConfig(key, value) {
    this._setQaConfig.run(key, value);
  }

  getQaConfig(key) {
    const row = this._getQaConfig.get(key);
    return row ? row.value : null;
  }

  getQaAgentIds() {
    const raw = this.getQaConfig('qa_agent_ids');
    return raw ? JSON.parse(raw) : [];
  }

  setQaAgentIds(ids) {
    this.setQaConfig('qa_agent_ids', JSON.stringify(ids));
  }

  submitQaReport(taskId, agentId, taskType, fields) {
    // Supersede any previous reports for this task
    this._supersedeQaReports.run(taskId);
    const now = new Date().toISOString();
    const result = this._insertQaReport.run(taskId, agentId, taskType, JSON.stringify(fields), now);
    return { id: Number(result.lastInsertRowid), task_id: taskId, agent_id: agentId, task_type: taskType, fields, submitted_at: now };
  }

  getActiveQaReport(taskId) {
    const row = this._getActiveQaReport.get(taskId);
    if (!row) return null;
    return { ...row, fields: JSON.parse(row.fields) };
  }

  signQaReport(taskId, reportId, agentId, verdict, notes) {
    const now = new Date().toISOString();
    this._insertQaSignature.run(taskId, reportId, agentId, verdict, notes || null, now);
    return { task_id: taskId, report_id: reportId, agent_id: agentId, verdict, notes, signed_at: now };
  }

  getQaSignatures(reportId) {
    return this._getQaSignatures.all(reportId);
  }

  getQaSignaturesByTask(taskId) {
    return this._getQaSignaturesByTask.all(taskId);
  }

  getQaStatus(taskId) {
    const report = this.getActiveQaReport(taskId);
    if (!report) return { has_report: false, signatures: [], status: 'no_report' };
    const sigs = this.getQaSignatures(report.id);
    const qaIds = this.getQaAgentIds();
    const rejected = sigs.find(s => s.verdict === 'rejected');
    if (rejected) return { has_report: true, report, signatures: sigs, status: 'rejected', rejected_by: rejected.agent_id, notes: rejected.notes };
    const approvals = sigs.filter(s => s.verdict === 'approved');
    const allSigned = qaIds.length > 0 && qaIds.every(id => approvals.some(s => s.agent_id === id));
    if (allSigned) return { has_report: true, report, signatures: sigs, status: 'approved' };
    return { has_report: true, report, signatures: sigs, status: 'pending', approved_by: approvals.map(s => s.agent_id) };
  }

  // ---- Message/event queries ----

  // A row count is not a size. Fifty ordinary rows read fine; fifty long ones
  // came to 83,000 characters, which no agent could take in -- and because the
  // fifty-row cap was not reached, nothing said the read was page-limited. The
  // read that failed hardest reported no problem at all.
  //
  // So bound the page by characters as well. Bounding here rather than in the
  // renderer is what makes it safe: the MCP acks exactly the rows it was sent
  // (`data.messages`), so a row left out of this page stays unread and comes
  // back on the next call, while a row dropped at render time would be acked
  // and lost. Fetch less, never render less.
  //
  // `text` is the bulk of a rendered row but not all of it -- chips and
  // attachments resolve in the MCP afterwards -- so this is a bound, not an
  // exact size. Always return at least one row: an oversized message must still
  // be deliverable, or it would sit at the head of the unread set forever and
  // wedge the inbox behind it.
  //
  // The default budget walks from the oldest and leaves a newer tail unread.
  // The separate recent view walks from the newest and leaves older rows
  // unread. Both return the selected page in chronological order so callers
  // can acknowledge exactly what they received without reversing history.
  getInboxDeliveriesLimited(agentId, limit = 50, charBudget = 24000, options = {}) {
    const n = Math.max(1, Math.min(Number.parseInt(String(limit), 10) || 50, 200));
    const recent = options?.view === 'recent';
    // Hydrated like every other event read, so rows carry `recipients`.
    const rows = FleetStore.hydrateEvents(this._query(recent ? this._getInboxDeliveriesRecentLimited : this._getInboxDeliveriesLimited, agentId, n));
    const budget = Math.max(1, Number.parseInt(String(charBudget), 10) || 24000);
    const page = [];
    let used = 0;
    for (const row of rows) {
      if (page.length && used + (row?.text?.length || 0) > budget) break;
      used += row?.text?.length || 0;
      page.push(row);
    }
    return recent ? page.reverse() : page;
  }

  getInboxDeliveryCount(agentId) {
    return this._getInboxDeliveryCount.get(agentId).c;
  }

  getNewestUnreadAt(agentId) {
    return this._getNewestUnreadAt.get(agentId)?.t || null;
  }

  // See _getUnreadRaisedFleetWide. Reading this never marks anything read: it
  // is a question about the fleet, not a delivery to the caller, and the caller
  // is usually not the recipient. Answering it must not consume the alert.
  getUnreadRaisedFleetWide(sinceIso, limit = 40) {
    const n = Math.max(1, Math.min(Number.parseInt(String(limit), 10) || 40, 100));
    // Hydrated like every other event read, so rows carry `recipients`.
    return FleetStore.hydrateEvents(this._query(this._getUnreadRaisedFleetWide, String(sinceIso), n));
  }

  // Return agent IDs that used editor tools (Edit/Write/NotebookEdit) on files in
  // `buildFiles` (array of absolute paths) since `since` (ISO timestamp).
  // Used to notify agents who might be responsible for a mirror failure — only agents
  // whose edits postdate the last successful mirror can be at fault.
  recentDocAgents(buildFiles, since) {
    if (!buildFiles?.length || !since) return []
    try {
      const placeholders = buildFiles.map(() => '?').join(',')
      const rows = this.db.prepare(`
        SELECT DISTINCT from_id as id FROM events
        WHERE type = 'activity'
          AND timestamp > ?
          AND text IN ('Edit', 'Write', 'NotebookEdit')
          AND json_extract(metadata, '$.arg') IN (${placeholders})
          AND from_id IS NOT NULL AND from_id != 'fleet:skip'
      `).all(since, ...buildFiles)
      return rows.map(r => r.id)
    } catch {
      return []
    }
  }

  markRead(agentId) {
    // Return event IDs that were marked read (for read-receipt broadcast)
    const ids = this.db.prepare(`SELECT event_id FROM recipients WHERE agent_id = ? AND read = 0`).all(agentId).map(r => r.event_id);
    this._markRead.run(agentId);
    return ids;
  }

  markEventsRead(agentId, eventIds = []) {
    const ids = [...new Set((eventIds || []).map(id => Number(id)).filter(Number.isFinite))];
    if (!ids.length) return [];
    const markOne = this.db.transaction((rows) => {
      const marked = [];
      for (const eventId of rows) {
        const before = this._getUnreadForEvent.get(eventId, agentId);
        if (!before || before.read) continue;
        this._markEventRead.run(eventId, agentId);
        marked.push(eventId);
      }
      return marked;
    });
    return markOne(ids);
  }

  // Mark a single event as read for one recipient. Used by terminal-card
  // dismissal: clicking X on a terminal_card marks just THAT event read,
  // so it doesn't auto-pop on reload, but other unread chats for the
  // recipient are unaffected.
  markEventRead(eventId, agentId) {
    const result = this._markEventRead.run(eventId, agentId);
    return result.changes > 0;
  }

  markEventUnread(eventId, agentId) {
    const ts = this.db.prepare('SELECT timestamp FROM events WHERE id = ?').get(eventId)?.timestamp || null;
    this._insertRecipient.run(eventId, agentId, ts, 0);
    const result = this.db.prepare('UPDATE recipients SET read = 0 WHERE event_id = ? AND agent_id = ?').run(eventId, agentId);
    return result.changes > 0;
  }

  createReviewedAction(from, to, manifest) {
    if (!from || !to) throw new Error('Missing reviewed action participants');
    const digest = reviewDigest(manifest);
    const reviewedAction = { manifest, digest, revision: 0, writer: from, destinationKey: destinationKey(manifest), state: 'pending' };
    return this._insertEventRecord({ type: 'terminal_attention', from, to, text: actionTitles[manifest.kind],
      metadata: { agentId: from, reviewedAction } }, { notify: true }, true);
  }

  // Only these typed operations replace lifecycle fields. BEGIN IMMEDIATE
  // serializes competing workers, including the unresolved-destination check.
  _transitionReview(id, kind, digest, expected, transition) {
    return this.db.transaction(() => {
      const row = this.getEventById(id);
      const review = row?.metadata?.reviewedAction;
      if (row?.type !== 'terminal_attention' || !review || review.manifest.kind !== kind || review.digest !== digest) {
        throw new Error('Review identity or digest differs');
      }
      if (review.state !== expected) return { changed: false, state: review.state };
      const patch = transition(review, new Date().toISOString());
      const result = this.db.prepare(`UPDATE events SET metadata = json_set(metadata, '$.reviewedAction', json(?))
        WHERE id = ? AND json_extract(metadata, '$.reviewedAction.state') = ?`).run(
        JSON.stringify({ ...review, ...patch, revision: (review.revision || 0) + 1 }), id, expected);
      return { changed: result.changes === 1, state: patch.state };
    }).immediate();
  }

  decideReviewedAction(id, kind, digest, decision, principalKind) {
    if (principalKind !== 'operator' || !['allow', 'decline'].includes(decision)) throw new Error('Invalid operator decision');
    return this._transitionReview(id, kind, digest, 'pending', (_, at) => ({
      state: decision === 'allow' ? 'allowed' : 'declined', decision: { value: decision, role: principalKind, at },
    }));
  }

  claimReviewedAction(id, kind, digest, observedDigest, writer, differences = []) {
    if (!writer || !/^[a-f0-9]{64}$/.test(observedDigest)) throw new Error('Missing writer or observation');
    const claimId = crypto.randomUUID();
    const result = this._transitionReview(id, kind, digest, 'allowed', (review, at) => {
      if (review.writer !== writer) throw new Error('Different reviewed writer');
      if (observedDigest !== digest) return { state: 'stale', observedDigest, observedAt: at, differences };
      const blocked = this.db.prepare(`SELECT id FROM events WHERE type = 'terminal_attention' AND id <> ?
        AND (json_extract(metadata, '$.reviewedAction.destinationKey') = ?
          OR (? = 'course' AND json_extract(metadata, '$.reviewedAction.manifest.destination.checkout') = ?))
        AND json_extract(metadata, '$.reviewedAction.state') IN ('running','unknown','partial') LIMIT 1`)
        .get(id, review.destinationKey, kind, review.manifest.destination.checkout || null);
      if (blocked) throw new Error(`Reconcile reviewed action ${blocked.id} before starting another operation`);
      return { state: 'running', claim: { id: claimId, writer, at } };
    });
    return result.changed && result.state === 'running' ? { ...result, claimId } : result;
  }

  recordReviewedPushHead(id, digest, claimId, head, tree, parent) {
    return this._transitionReview(id, 'course', digest, 'running', (review, at) => {
      const { manifest } = review;
      if (!claimId || review.claim.id !== claimId || review.pushHead || !/^[a-f0-9]{40}$/.test(head)
          || tree !== manifest.tree || (manifest.commit.existing ? head !== manifest.commit.existing : parent !== manifest.commit.parent)) {
        throw new Error('Prepared commit differs or has already been recorded');
      }
      return { state: 'running', pushHead: { head, tree, at } };
    });
  }

  finishReviewedAction(id, kind, digest, claimId, result) {
    return this._transitionReview(id, kind, digest, 'running', (review, at) => {
      if (!claimId || review.claim.id !== claimId) throw new Error('Different writer claim');
      if (result?.state === 'pushed' && review.pushHead?.head !== result.observedHead) throw new Error('Remote head differs from recorded push');
      const verified = checkResult(review.manifest, result);
      return { state: verified.state, result: { ...verified, at } };
    });
  }

  // Reconciliation records current observations under the same writer lock.
  // Never return a claim, clear the first outcome or put a decision back in queue.
  reconcileReviewedAction(id, kind, digest, expected, claimId, writer, observation) {
    if (!['running','unknown','partial'].includes(expected)) throw new Error('Review is not awaiting reconciliation');
    return this._transitionReview(id, kind, digest, expected, (review, at) => {
      if (review.writer !== writer || !claimId || review.claim.id !== claimId) throw new Error('Different writer claim');
      const proven = checkReconciliation(review, observation);
      return { state: proven.state, reconciliation: { ...proven, previousState: review.state, at } };
    });
  }

  respondToLegacyPrompt(id, response) {
    const patch = response === 'approved' ? { approvedAt: new Date().toISOString() } : { rejectedAt: new Date().toISOString() };
    const result = this.db.prepare(`UPDATE events SET metadata = json_patch(COALESCE(metadata, '{}'), ?)
      WHERE id = ? AND json_type(metadata, '$.reviewedAction') IS NULL`).run(JSON.stringify(patch), id);
    return result.changes === 1 ? patch : null;
  }

  claimTimerTerminal(eventId, { to, metadataPatch, unread = false } = {}) {
    const claim = this.db.transaction(() => {
      const result = this.db.prepare(`
        UPDATE events
        SET metadata = json_patch(COALESCE(metadata, '{}'), ?)
        WHERE id = ?
          AND type = 'timer'
          AND json_extract(COALESCE(metadata, '{}'), '$.pending') = 1
      `).run(JSON.stringify(metadataPatch), eventId);
      if (result.changes === 0) return false;
      if (unread && to) {
        const ts = this.db.prepare('SELECT timestamp FROM events WHERE id = ?').get(eventId)?.timestamp || null;
        this._insertRecipient.run(eventId, to, ts, 0);
        this.db.prepare('UPDATE recipients SET read = 0 WHERE event_id = ? AND agent_id = ?').run(eventId, to);
      }
      return true;
    });
    return claim();
  }

  updateEventMetadata(eventId, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Expected a metadata patch');
    this._updateEventMetadata.run(JSON.stringify(patch), eventId);
  }

  // Who last touched this source file, and when. One row, index-served.
  //
  // The activity events this reads are the same ones the daemon's JSONL
  // ingester already pushed here. The attribution log this replaces derived a
  // second copy of them into its own JSONL -- storing `fleet_activity_event_id`,
  // the primary key of the row it was duplicating, beside the duplicate. Skip,

  // Overwrite metadata wholesale. NOT updateEventMetadata with a different
  // name: that one merges with json_patch, so a key the caller deliberately
  // dropped would survive, and a null value would delete a key rather than
  // store one. Callers here have already derived the complete object.
  replaceEventMetadata(eventId, metadata) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Expected metadata');
    this._replaceEventMetadata.run({ metadata: JSON.stringify(metadata), id: eventId });
  }

  updateRecipientAttachment(eventId, recipientId, attachmentId, record, { supersede = false, now = new Date().toISOString() } = {}) {
    return this.db.transaction(() => {
      const event = this.getEventById(eventId);
      if (!event) return null;
      let metadata = setRecipientAttachmentState(event.metadata || {}, recipientId, attachmentId, record);
      let supersededNow = false;
      if (supersede) {
        const recipient = metadata.recipient_refs[recipientId] || {};
        const ids = new Set((recipient.placeholder_superseded_attachment_ids || []).map(String));
        supersededNow = !ids.has(String(attachmentId));
        ids.add(String(attachmentId));
        metadata.recipient_refs[recipientId] = {
          ...recipient,
          placeholder_superseded_at: recipient.placeholder_superseded_at || now,
          placeholder_superseded_attachment_ids: Array.from(ids),
        };
      }
      this._replaceEventMetadata.run({ metadata: JSON.stringify(metadata), id: eventId });
      return { metadata, supersededNow };
    }).immediate();
  }

  // Record that a recipient's notice was not delivered, against the metadata as
  // it stands inside one transaction. The caller's outcomes arrive after the
  // delivery attempts, which is exactly when notified_at and materialized
  // attachments are landing, so a read-modify-replace from outside would
  // overwrite them. Only the named recipients' entries are touched, only while
  // they carry no notified_at, and every other field is preserved.
  recordUndeliveredRecipients(eventId, outcomes) {
    const byRecipient = new Map(Object.entries(outcomes || {}));
    if (!byRecipient.size) return null;
    return this.db.transaction(() => {
      const event = this.getEventById(eventId);
      if (!event) return null;
      const metadata = event.metadata || {};
      let changed = false;
      const apply = entries => {
        if (!Array.isArray(entries)) return entries;
        return entries.map(entry => {
          const outcome = entry?.recipient ? byRecipient.get(entry.recipient) : null;
          if (!outcome || entry.notified_at) return entry;
          changed = true;
          return { ...entry, ...outcome };
        });
      };
      const next = {
        ...metadata,
        ...(metadata.recipient_delivery ? { recipient_delivery: apply(metadata.recipient_delivery) } : {}),
        ...(metadata.subscription_deliveries ? { subscription_deliveries: apply(metadata.subscription_deliveries) } : {}),
      };
      if (!changed) return null;
      this._replaceEventMetadata.run({ metadata: JSON.stringify(next), id: eventId });
      return next;
    }).immediate();
  }

  replaceEventTextAndMetadata(eventId, newText, metadata) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Expected metadata');
    this._replaceEventTextAndMetadata.run({ text: newText, metadata: JSON.stringify(metadata), id: eventId });
  }

  // Does this agent's inbox show the event? The inbox is the delivery rows
  // (getInboxDeliveriesLimited joins on them), read or unread.
  inboxShowsEvent(eventId, agentId) {
    return !!this._getUnreadForEvent.get(eventId, agentId);
  }

  // Has this recipient's copy of the event not been read yet? Absent row and
  // read row are both "nothing pending"; only an existing unread row counts.
  isUnreadPending(eventId, agentId) {
    const row = this._unreadPendingRow.get(eventId, agentId);
    return !!row && !row.read;
  }

  terminalChatDuplicateExists(timestamp, fromId, toId, textPrefix) {
    return !!this._terminalChatDuplicate.get(timestamp, fromId, toId, textPrefix);
  }

  activityOperationDuplicateExists(operationId) {
    if (!operationId) return false;
    return !!this._activityOperationDuplicate.get(operationId);
  }

  updateEventText(eventId, newText) {
    this.db.prepare("UPDATE events SET text = ? WHERE id = ? AND json_type(metadata, '$.reviewedAction') IS NULL").run(newText, eventId);
  }

  // Edit a message in place, retaining the prior text in metadata.amend_history
  // (the accountability trail — so an "amend" that's really a new message is visible).
  amendEventText(eventId, newText) {
    const row = this.db.prepare('SELECT text, metadata FROM events WHERE id = ?').get(eventId);
    if (!row) return false;
    let meta = {};
    if (row.metadata) { try { meta = JSON.parse(row.metadata); } catch { meta = {}; } }
    if (!Array.isArray(meta.amend_history)) meta.amend_history = [];
    meta.amend_history.push({ text: row.text, ts: new Date().toISOString() });
    this.replaceEventTextAndMetadata(eventId, newText, meta);
    return true;
  }

  getChatCounterpartIdsForCandidates(humanId, candidateIds) {
    return chatCounterpartsForCandidates(this.db, humanId, candidateIds, this._hasIndex('idx_events_from_type_ts'));
  }

  getAgentActivityPage(agentId, options) {
    return agentActivityPage(this.db, agentId, options);
  }

  // Recent contacts outside the loaded chat page. Bound the index walk BEFORE
  // joining/grouping: a limit on the grouped result still scans all history and
  // blocks every other request on the store worker. Addressing remains historical.
  getLatestContactsTo(recipientId) {
    return this.db.prepare(`
      WITH recent AS MATERIALIZED (
        SELECT event_id, timestamp
        FROM recipients INDEXED BY idx_recipients_agent_ts
        WHERE agent_id = ? AND timestamp >= ?
        ORDER BY timestamp DESC
        LIMIT 10000
      )
      SELECT e.from_id AS agentId, MAX(e.timestamp) AS timestamp
      FROM recent r
      CROSS JOIN events e ON e.id = r.event_id
      WHERE e.type = 'chat' AND e.from_id != ?
      GROUP BY e.from_id
      ORDER BY timestamp DESC
    `).all(recipientId, new Date(Date.now() - 30 * 86400000).toISOString(), recipientId);
  }

  // Most recent chat message authored by `fromId` — the default amend target.
  getLatestChatFrom(fromId) {
    const row = this.db.prepare(
      `SELECT ${this._EVT} FROM events WHERE from_id = ? AND type = 'chat' ORDER BY id DESC LIMIT 1`
    ).get(fromId);
    if (!row) return null;
    const meta = row.metadata ? JSON.parse(row.metadata) : null;
    return { ...row, metadata: meta };
  }

  // Rows of the no-index walk window below: 25,000 newest fleet:tlda chats,
  // about 30 days at the November 2026 rate (~839/day). A standing older than
  // the window reads as none — one re-told warning per restart for that
  // project, self-healing once re-told — which beats the 60-80s full-history
  // scan this replaced: three 53-63s scans held the single store worker
  // during the 2026-11-24 reconnect storm and timed out provenance traffic.
  static STANDING_WALK_ROWS = 25000;

  // The newest chat that said a standing sync condition about `project`
  // (metadata.standing, written by server/lib/sync-warning-notices.mjs), so a
  // condition already told is not told again by a restarted daemon or server.
  // With the maintenance index present the query pins it (the planner is not
  // trusted here — see getChatMarkedEvents); without it, a bounded
  // newest-first walk over fleet:tlda's own chats, exact-matched in code.
  getLatestStandingSyncWarning(project) {
    if (this._hasStandingSyncWarningIndex) {
      const row = this.db.prepare(
        `SELECT ${this._EVT} FROM events INDEXED BY idx_events_standing_sync_warning
         WHERE type = 'chat' AND metadata LIKE '%"standing":%'
           AND json_extract(metadata, '$.docName') = ? AND from_id = 'fleet:tlda'
           AND json_extract(metadata, '$.standing') IS NOT NULL
         ORDER BY timestamp DESC, id DESC LIMIT 1`
      ).get(project);
      if (!row) return null;
      return { ...row, metadata: row.metadata ? JSON.parse(row.metadata) : null };
    }
    // The inner LIMIT bounds the rows SQLite examines; the LIKE prefilter
    // keeps JSON parsing off rows that cannot match; the exact docName and
    // standing match happens in code over the few survivors, so LIKE
    // metacharacters in a project name cannot change the answer. Unparseable
    // metadata is skipped, matching json_extract's NULL on the same row.
    const rows = this.db.prepare(`
      SELECT id, type, timestamp, from_id, text, metadata, task_id, agent_id FROM (
        SELECT id, type, timestamp, from_id, text, metadata, task_id, agent_id FROM events
        WHERE from_id = 'fleet:tlda' AND type = 'chat'
        ORDER BY timestamp DESC, id DESC LIMIT ${FleetStore.STANDING_WALK_ROWS}
      ) WHERE metadata LIKE '%"standing":%'
      ORDER BY timestamp DESC, id DESC
    `).all();
    for (const row of rows) {
      let meta = null;
      try { meta = row.metadata ? JSON.parse(row.metadata) : null; } catch { continue; }
      if (meta && meta.docName === project && meta.standing != null) {
        const { from_id, ...rest } = row;
        return { ...rest, from: from_id, metadata: meta };
      }
    }
    return null;
  }

  getEventById(eventId) {
    const row = this.db.prepare(`SELECT ${this._EVT} FROM events WHERE id = ?`).get(eventId);
    if (!row) return null;
    const event = FleetStore.hydrateEvent(row);
    return { ...event, metadata: event.metadata ? JSON.parse(event.metadata) : null };
  }

  // Chat messages that carry highlighter marks (metadata.chat_marks), oldest
  // first. The LIKE prefilter keeps json_extract off rows that cannot match.
  // Pin the covering index: deployed SQLite otherwise chooses the type index
  // even with this partial index present, scanning every historical chat.
  getChatMarkedEvents({ since = null, limit = 2000 } = {}) {
    const rows = this.db.prepare(`
      SELECT id, timestamp,
        json_extract(metadata, '$.chat_marks') AS chat_marks,
        json_quote(json_extract(metadata, '$.context.doc')) AS context_doc
      FROM events INDEXED BY idx_events_chat_marks
      WHERE type = 'chat'
        AND metadata LIKE '%"chat_marks"%'
        AND json_array_length(json_extract(metadata, '$.chat_marks')) > 0
        AND (? IS NULL OR timestamp >= ?)
      ORDER BY timestamp ASC
      LIMIT ?
    `).all(since, since, limit);
    // The chat-plan handler consumes only these fields. Avoid fetching text,
    // recipients and unrelated metadata out of the event table for each mark.
    return rows.map(row => ({
      id: row.id,
      timestamp: row.timestamp,
      metadata: {
        chat_marks: JSON.parse(row.chat_marks),
        context: { doc: JSON.parse(row.context_doc) || null },
      },
    }));
  }

  // One message's version history, not a conversation/history page. The same
  // target index as the latest-amend lookup supplies versions in record order.
  getAmendsForEvent(eventId) {
    const rows = this.db.prepare(`
      SELECT ${this._EVT} FROM events
      WHERE type = 'amend' AND id > ?
        AND json_extract(metadata, '$.amends') = ?
      ORDER BY id ASC
    `).all(Number(eventId) || 0, eventId);
    return FleetStore.hydrateEvents(rows).map(event => ({
      ...event, metadata: event.metadata ? JSON.parse(event.metadata) : null,
    }));
  }

  getLatestAmendForEvent(eventId) {
    const numId = Number(eventId) || 0;
    // idx_events_amend_target seeks this original id, already newest-first;
    // it avoids reading the metadata of unrelated later amendments.
    const row = this.db.prepare(`
      SELECT ${this._EVT}
      FROM events
      WHERE type = 'amend'
        AND id > ?
        AND json_extract(metadata, '$.amends') = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(numId, eventId);
    if (!row) return null;
    const event = FleetStore.hydrateEvent(row);
    return { ...event, metadata: event.metadata ? JSON.parse(event.metadata) : null };
  }

  getSessionEntryById(entryId) {
    const row = this.db.prepare(`
      SELECT id, agent_id AS agentId, session_id AS sessionId, role, timestamp, text
      FROM session_entries WHERE id = ?
    `).get(entryId)
    return row ? { source: 'session', ...row } : null
  }

  listPendingTimerEvents() {
    // The LIKE prefilter keeps json_extract off fired and cancelled timers
    // (pending:false, the bulk of timer history); the exact predicate stays
    // in SQL so the returned set is unchanged. Pending is always a JSON
    // boolean — creation writes true, fire/cancel patch false — so the
    // literal `true` prefilter cannot miss a pending timer.
    const rows = this.db.prepare(`
      SELECT ${this._EVT}
      FROM events
      WHERE type = 'timer'
        AND metadata LIKE '%"pending":true%'
        AND json_extract(COALESCE(metadata, '{}'), '$.pending') = 1
      ORDER BY json_extract(metadata, '$.fire_at') ASC, id ASC
    `).all();
    return FleetStore.hydrateEvents(rows).map(row => ({
      ...row,
      metadata: row.metadata ? JSON.parse(row.metadata) : null,
    }));
  }

  // `agents` is the exact set of fleet ids the normal chat history is filtered to.
  // Broad name-history or lineage expansion belongs only in explicit search.
  // `order` is the order rows come back in, done in SQL.
  //
  // The newest rows are always what's wanted, so the inner query is DESC either
  // way — that's what the (col, timestamp DESC) indexes are for. `order` only
  // decides how the already-selected page is sorted on the way out. Doing it
  // here means no caller reverses an array: the subscription's history walker
  // wants newest-first, the panel wants chronological, and both just ask.
  /**
   * Chat history over (time range, agent list) blocks, as one disjunction.
   *
   * Each block carries the agent list that was exact over its own range, so this
   * reads the rows that involve the right agents rather than everything in the
   * range. One statement, not one per block — the blocks ARE the disjunction.
   *
   * A block with an empty agent list is dropped rather than queried: nobody held
   * the filter's labels then, so nothing in that range can match. That pruning
   * is exact, not a heuristic.
   *
   * Each disjunct is bounded and limited on its own so SQLite can walk each
   * agent's `(id, timestamp)` index instead of materialising the range.
   */
  queryChatHistoryBlocks({ blocks, before = null, beforeId = null, limit = 50, order = 'asc', continuation = false } = {}, counts) {
    // RECIPIENT ARM AND EVENT TYPES. `recipients` holds every addressed event,
    // chat or not, and its index has no type. The recipient arm therefore takes
    // its top `limit` distinct events of ANY type and the type is tested on the merged page,
    // not inside the arm. Testing it inside the arm — after the arm's own LIMIT —
    // was a hole: a run of non-chat rows (task updates, receipts) filled the arm,
    // the arm returned fewer chat rows than it had, the sender arm's older rows
    // then set the page's floor, and every chat row the recipient arm had not
    // reached above that floor was skipped by the next cursor. A page of only
    // non-chat rows also read as "no more history".
    //
    // `continuation: true` returns a non-chat row on the page as
    // `{ id, timestamp, _skipped: true }`, so a caller paging by cursor moves past
    // it. Without the flag those rows are dropped and the page can be short.
    //
    // `before` is the CONTINUATION cursor and is not the same thing as a block's
    // own upper bound: the blocks come from label history and do not move
    // between reads, so without this a second read re-queries the same ranges
    // and hands back rows it already returned.
    const hasRowCursor = before && Number.isSafeInteger(beforeId) && beforeId > 0;
    const usable = (blocks || [])
      .filter(b => Array.isArray(b?.agentIds) && b.agentIds.length)
      .filter(b => !before || !b.from || b.from < before || (hasRowCursor && b.from === before));
    // The worker keeps one numeric sample with its existing queue timing.
    // Measure the effective blocks/chunks while compiling them; never copy ids.
    if (counts) Object.assign(counts, {
      hasBefore: before ? 1 : 0, hasRowCursor: hasRowCursor ? 1 : 0,
      blocks: usable.length, singletonBlocks: 0, splitBlocks: 0,
      totalMembers: 0, minMembers: 0, maxMembers: 0, chunks: 0, batches: 0,
      ...(Number.isSafeInteger(limit) && limit >= 0 ? { pageLimit: limit } : {}),
    });
    if (!usable.length) return [];
    const typePh = CHAT_HISTORY_EVENT_TYPES.map(() => '?').join(',');
    // The branches select only what the page is CHOSEN by. `_EVT` carries the
    // `to_json` correlated subquery, and inside a branch that subquery runs once
    // per candidate row — a probe into a 2.58M-row table for every row that the
    // outer LIMIT is about to discard. Counted on the live database at limit 100:
    //
    //   label        candidate rows   to_json probes, before -> after
    //   ops                   4,236          4,236 -> 100    (42x)
    //   bot                   5,905          5,905 -> 100    (59x)
    //   fleet                 9,868          9,868 -> 100    (99x)
    //   dot-claude           12,281         12,281 -> 100   (123x)
    //
    // So the page is picked on (id, timestamp) and the winners are hydrated once,
    // below. Warm that is worth 7-27%; the probes are random reads into
    // `recipients`, so cold it should be worth more, and how much more is
    // unmeasured — a cold run needs a page cache nobody may drop on this box.
    const E = 'id, timestamp';
    const maxBlockIds = 500;
    const maxBatchParams = 8000;
    const maxBatchParts = 150;
    const batches = [];
    let currentBatch = { parts: [], params: [] };
    // Pin the ordered agent indexes. On the live store SQLite instead chose
    // idx_events_type_id for both event branches and idx_recipients_agent for
    // recipients, sorting whole histories and blocking roster reads for minutes.
    for (const block of usable) {
      const allIds = [...new Set(block.agentIds)];
      if (!allIds.length) continue;
      // A membership end is exclusive even when it coincides with the cursor.
      const cursorCutsBlock = before && (!block.to || before < block.to);
      const upper = cursorCutsBlock ? before : block.to;
      const useRowId = cursorCutsBlock && hasRowCursor;
      const range = idColumn => {
        const end = useRowId ? ` AND (timestamp, ${idColumn}) < (?, ?)` : upper ? ' AND timestamp < ?' : '';
        return end + (block.from ? ' AND timestamp >= ?' : '');
      };
      const rangeParams = [];
      if (upper) rangeParams.push(upper);
      if (useRowId) rangeParams.push(beforeId);
      if (block.from) rangeParams.push(block.from);

      if (counts) {
        const n = allIds.length;
        if (n === 1) counts.singletonBlocks++;
        if (n > maxBlockIds) counts.splitBlocks++;
        counts.totalMembers += n;
        counts.minMembers = counts.minMembers ? Math.min(counts.minMembers, n) : n;
        counts.maxMembers = Math.max(counts.maxMembers, n);
      }
      for (let offset = 0; offset < allIds.length; offset += maxBlockIds) {
        if (counts) counts.chunks++;
        const ids = allIds.slice(offset, offset + maxBlockIds);
        const ph = ids.map(() => '?').join(',');

        // Sender and recipient are two SOURCES, and OR-ing them across one scan
        // cannot use either one's sort order — SQLite falls back to walking every
        // event of the type with a correlated subquery per row, then sorting in a
        // temp b-tree. Measured at 64ms against 23ms for the unscoped query it was
        // meant to beat. Pull n from each source's own (id, timestamp DESC) index
        // instead and merge, exactly as the agent branch of queryChatHistory does
        // and for the same reason.
        const arm0Sql = `SELECT ${E} FROM events INDEXED BY idx_events_from
           WHERE type IN (${typePh}) AND from_id IN (${ph})${range('id')}
           ORDER BY timestamp DESC, id DESC LIMIT ?`;

        // The recipient branch JOINS the indexed lookup instead of testing
        // membership against it, and the difference is the whole cost of this
        // function. As `events.id IN (SELECT ...)` the planner read off the live
        // 20.15 GB database on 2026-09-20 was:
        //
        //   SEARCH events USING COVERING INDEX idx_events_type (type=? AND timestamp>? AND timestamp<?)
        //   LIST SUBQUERY 1
        //     SEARCH recipients USING INDEX idx_recipients_agent_ts (agent_id=? ...)
        //   USE TEMP B-TREE FOR ORDER BY
        //
        // — it drove from the type index and walked EVERY event of every chat
        // type in the window, testing each against the list, with the sort
        // preventing the LIMIT from being pushed down. So the cost scaled with
        // the size of the time window rather than the size of the page. The inner
        // lookup is the cheap side: `idx_recipients_agent_ts` already yields at
        // most `limit` ids.
        //
        // That is not a theoretical cost. On 2026-09-20T03:19Z it held the single
        // store worker long enough to stall the whole fleet: 7,216 random 4 KB
        // page reads per second across 15.1-19.6 GB of the file, six chat inserts
        // queued behind it each reporting ~121.8 SECONDS, queue depth 268.
        //
        // CROSS JOIN rather than JOIN: in SQLite that is the documented way to
        // FIX the loop order rather than suggest it, and being suggested is
        // exactly what failed here. It changes no rows — only which side drives.
        // An event can match several recipients in the chunk. Count it once
        // before LIMIT, or an older sender row can move the cursor past it.
        // The (event_id, agent_id) primary key already does this for one agent.
        const recipientId = ids.length === 1 ? 'event_id' : 'DISTINCT event_id';
        const arm1Sql = `SELECT events.id, events.timestamp FROM (
            SELECT ${recipientId} FROM recipients INDEXED BY idx_recipients_agent_ts
             WHERE agent_id IN (${ph})${range('event_id')}
             ORDER BY timestamp DESC, event_id DESC LIMIT ?
          ) r
          CROSS JOIN events ON events.id = r.event_id
           WHERE 1${range('id')}
           ORDER BY timestamp DESC, id DESC LIMIT ?`;

        // `agent_id` is the actor on an activity-shaped row, which is neither
        // sender nor recipient and has its own index.
        const arm2Sql = `SELECT ${E} FROM events INDEXED BY idx_events_agent
           WHERE type IN (${typePh}) AND agent_id IN (${ph})${range('id')}
           ORDER BY timestamp DESC, id DESC LIMIT ?`;

        const subParams = [
          ...CHAT_HISTORY_EVENT_TYPES, ...ids, ...rangeParams, limit,
          ...ids, ...rangeParams, limit, ...rangeParams, limit,
          ...CHAT_HISTORY_EVENT_TYPES, ...ids, ...rangeParams, limit,
        ];

        if (
          currentBatch.parts.length > 0 &&
          (currentBatch.parts.length + 3 > maxBatchParts ||
            currentBatch.params.length + subParams.length + 1 > maxBatchParams)
        ) {
          batches.push(currentBatch);
          currentBatch = { parts: [], params: [] };
        }

        currentBatch.parts.push(
          `SELECT * FROM (\n          ${arm0Sql})`,
          `SELECT * FROM (\n          ${arm1Sql})`,
          `SELECT * FROM (\n          ${arm2Sql})`,
        );
        currentBatch.params.push(...subParams);
      }
    }
    if (currentBatch.parts.length > 0) batches.push(currentBatch);
    if (counts) counts.batches = batches.length;
    if (!batches.length) return [];

    const outer = order === 'desc' ? 'DESC' : 'ASC';
    const chatPage = rows => {
      const out = [];
      for (const row of rows) {
        if (CHAT_HISTORY_EVENT_TYPES.includes(row.type)) out.push(FleetStore.hydrateEvent(row));
        else if (continuation) out.push({ id: row.id, timestamp: row.timestamp, _skipped: true });
      }
      return out;
    };
    if (batches.length === 1) {
      const [batch] = batches;
      // Pick the newest distinct events first, then hydrate in the requested order.
      const rows = this.db.prepare(
        `SELECT ${this._EVTE} FROM events e
          JOIN (SELECT id FROM (${batch.parts.join(' UNION ')})
                 ORDER BY timestamp DESC, id DESC LIMIT ?) pick
            ON pick.id = e.id
          ORDER BY e.timestamp ${outer}, e.id ${outer}`
      ).all(...batch.params, limit);
      // Same exit as queryChatHistory: `to_json` becomes the `recipients` array
      // here or not at all. Returning raw rows leaves every `to:` term matching
      // nothing, which is silent history loss rather than an error.
      return chatPage(rows);
    }

    const compareDesc = (a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp > b.timestamp ? -1 : 1;
      return b.id - a.id;
    };
    const byId = new Map();
    // A global top-K event must be in the distinct top K of a batch that
    // contains it. Presentation order applies only after the global cut.
    for (const batch of batches) {
      const batchRows = this.db.prepare(
        `SELECT id, timestamp FROM (${batch.parts.join(' UNION ')})
          ORDER BY timestamp DESC, id DESC LIMIT ?`
      ).all(...batch.params, limit);
      for (const row of batchRows) byId.set(row.id, row);
    }

    const picked = [...byId.values()].sort(compareDesc).slice(0, limit);
    if (!picked.length) return [];
    const pickPh = picked.map(() => '?').join(',');
    const rows = this.db.prepare(
      `SELECT ${this._EVTE} FROM events e
        WHERE e.id IN (${pickPh})
        ORDER BY e.timestamp ${outer}, e.id ${outer}`
    ).all(...picked.map(r => r.id));
    return chatPage(rows);
  }

  queryChatHistory({ before, agents, limit = 50, order = 'asc' } = {}) {
    const outer = order === 'desc' ? 'DESC' : 'ASC';
    let rows;
    const ids = Array.isArray(agents) ? agents : [];
    if (ids.length > 0) {
      const exactIds = [...new Set(ids)];
      const typePh = CHAT_HISTORY_EVENT_TYPES.map(() => '?').join(',');
      const E = this._EVT;
      const maxAgentIds = 4000;
      // OR-across-two-sources can't use an index's sort order, so the naive
      // single-pass form makes SQLite materialize + temp-sort EVERY matching row
      // before the limit (125k+ for a high-volume id like fleet:skip) —
      // synchronously freezing the event loop on a hot path. Instead pull n from
      // each source's own (id, timestamp DESC) index in sorted order, then merge:
      // touches ~2n rows, not the whole history. The global top-n by timestamp of
      // (from ∪ received) is always within (top-n of from) ∪ (top-n of received),
      // so the result is identical. UNION (not UNION ALL) dedupes rows where the
      // id is both sender and recipient.
      //
      // The received branch now walks idx_recipients_agent_ts and joins events by
      // primary key. That is why `recipients` carries the event timestamp: it is
      // what keeps this branch index-ordered rather than a full sort.
      // As `events.id IN (SELECT ...)` the planner did NOT do what the comment
      // above describes. Read off the live 20.15 GB database on 2026-09-20:
      //
      //   SEARCH events USING COVERING INDEX idx_events_type (type=?)
      //   LIST SUBQUERY 1
      //     SEARCH recipients USING INDEX idx_recipients_agent (agent_id=?)
      //   USE TEMP B-TREE FOR ORDER BY
      //
      // It drove from the type index with NO timestamp bound, so it walked
      // every event of every chat type in the whole history — the sibling
      // defect in queryChatHistoryBlocks at least had a window to be bounded
      // by, and that one still stalled the entire fleet for over two minutes.
      // It also lands on idx_recipients_agent (agent_id, read) rather than the
      // ordered idx_recipients_agent_ts, because with no timestamp predicate
      // there is nothing for the ordered index to serve.
      //
      // CROSS JOIN fixes the loop order instead of suggesting it, which is the
      // whole difference: the intent recorded above was correct and was never
      // what ran.
      if (exactIds.length <= maxAgentIds) {
        const ph = exactIds.map(() => '?').join(',');
        const recvBranch = (withBefore) => `SELECT * FROM (
              SELECT ${E} FROM (
                SELECT event_id FROM recipients
                WHERE agent_id IN (${ph})${withBefore ? ' AND timestamp < ?' : ''}
                ORDER BY timestamp DESC LIMIT ?
              ) r
              CROSS JOIN events ON events.id = r.event_id
              WHERE type IN (${typePh})
              ORDER BY timestamp DESC LIMIT ?)`;
        if (before) {
          const sql = `SELECT * FROM (SELECT * FROM (
              SELECT * FROM (SELECT ${E} FROM events WHERE timestamp < ? AND type IN (${typePh}) AND from_id IN (${ph}) ORDER BY timestamp DESC LIMIT ?)
              UNION
              ${recvBranch(true)}
            ) ORDER BY timestamp DESC LIMIT ?) ORDER BY timestamp ${outer}`;
          rows = this._query(this.db.prepare(sql),
            before, ...CHAT_HISTORY_EVENT_TYPES, ...exactIds, limit,
            ...exactIds, before, limit, ...CHAT_HISTORY_EVENT_TYPES, limit,
            limit);
        } else {
          const sql = `SELECT * FROM (SELECT * FROM (
              SELECT * FROM (SELECT ${E} FROM events WHERE type IN (${typePh}) AND from_id IN (${ph}) ORDER BY timestamp DESC LIMIT ?)
              UNION
              ${recvBranch(false)}
            ) ORDER BY timestamp DESC LIMIT ?) ORDER BY timestamp ${outer}`;
          rows = this._query(this.db.prepare(sql),
            ...CHAT_HISTORY_EVENT_TYPES, ...exactIds, limit,
            ...exactIds, limit, ...CHAT_HISTORY_EVENT_TYPES, limit,
            limit);
        }
      } else {
        const byId = new Map();
        for (let offset = 0; offset < exactIds.length; offset += maxAgentIds) {
          const chunkIds = exactIds.slice(offset, offset + maxAgentIds);
          const ph = chunkIds.map(() => '?').join(',');
          const recvBranch = (withBefore) => `SELECT * FROM (
                SELECT events.id, events.timestamp FROM (
                  SELECT event_id FROM recipients
                  WHERE agent_id IN (${ph})${withBefore ? ' AND timestamp < ?' : ''}
                  ORDER BY timestamp DESC LIMIT ?
                ) r
                CROSS JOIN events ON events.id = r.event_id
                WHERE type IN (${typePh})
                ORDER BY timestamp DESC LIMIT ?)`;
          const chunkRows = before
            ? this.db.prepare(`SELECT id, timestamp FROM (
                SELECT * FROM (SELECT id, timestamp FROM events WHERE timestamp < ? AND type IN (${typePh}) AND from_id IN (${ph}) ORDER BY timestamp DESC LIMIT ?)
                UNION
                ${recvBranch(true)}
              ) ORDER BY timestamp DESC, id DESC LIMIT ?`).all(
                before, ...CHAT_HISTORY_EVENT_TYPES, ...chunkIds, limit,
                ...chunkIds, before, limit, ...CHAT_HISTORY_EVENT_TYPES, limit,
                limit,
              )
            : this.db.prepare(`SELECT id, timestamp FROM (
                SELECT * FROM (SELECT id, timestamp FROM events WHERE type IN (${typePh}) AND from_id IN (${ph}) ORDER BY timestamp DESC LIMIT ?)
                UNION
                ${recvBranch(false)}
              ) ORDER BY timestamp DESC, id DESC LIMIT ?`).all(
                ...CHAT_HISTORY_EVENT_TYPES, ...chunkIds, limit,
                ...chunkIds, limit, ...CHAT_HISTORY_EVENT_TYPES, limit,
                limit,
              );
          for (const row of chunkRows) {
            byId.set(row.id, row);
          }
        }
        const picked = [...byId.values()]
          .sort((a, b) => (a.timestamp !== b.timestamp ? (a.timestamp > b.timestamp ? -1 : 1) : b.id - a.id))
          .slice(0, limit);
        if (!picked.length) {
          rows = [];
        } else {
          const pickPh = picked.map(() => '?').join(',');
          rows = this._query(
            this.db.prepare(
              `SELECT ${E} FROM events WHERE id IN (${pickPh}) ORDER BY timestamp ${outer}, id ${outer}`
            ),
            ...picked.map(r => r.id),
          );
        }
      }
    } else if (before) {
      rows = this._query(outer === 'DESC' ? this._queryEventsBeforeDesc : this._queryEventsBefore,
        before, ...CHAT_HISTORY_EVENT_TYPES, limit);
    } else {
      rows = this._query(outer === 'DESC' ? this._queryEventsLatestDesc : this._queryEventsLatest,
        ...CHAT_HISTORY_EVENT_TYPES, limit);
    }
    return FleetStore.hydrateEvents(rows);
  }

  // Give raw `events` rows the display fields a chat line needs: the aliases the
  // renderer reads, the read flag, and the from/to labels.
  //
  // Subscription history rows use the same display shape as live delivery.
  // `readerId` is who is looking. Read state is per recipient, so an event with
  // several recipients has no single answer: without a reader this used to ask
  // "is this unread by ANYONE", which is correct only while every event has
  // exactly one recipient and is wrong for everybody once one has several.
  //
  // `readBy` carries the full picture the sender needs — how many of the
  // recipients have read it — which is what the fractional receipt renders.
  resolveChatRows(events, { serverOwnerId = null, serverOwnerName = null, readerId = null } = {}) {
    const rows = events.map(e => ({
      ...e,
      event_type: e.event_type ?? e.type,
      from: e.from,
      recipients: e.recipients || [],
      agent: e.agent ?? e.agent_id,
    }));

    const agentMap = { ...this.getAgentNameMap() };
    if (serverOwnerId || serverOwnerName) {
      agentMap.web = agentMap[serverOwnerId] || serverOwnerName || serverOwnerId || 'web';
    }

    const readCounts = new Map();
    const readersByEvent = new Map();
    const readByReader = new Set();
    const eventIds = rows.map(e => e.id).filter(id => id != null);
    if (eventIds.length) {
      const placeholders = eventIds.map(() => '?').join(',');
      try {
        const states = this.db.prepare(
          `SELECT event_id, agent_id, read FROM recipients WHERE event_id IN (${placeholders})`
        ).all(...eventIds);
        for (const r of states) {
          if (r.read) {
            readCounts.set(r.event_id, (readCounts.get(r.event_id) || 0) + 1);
            // Who, not just how many: the sender's receipt names the recipients
            // who have read it on hover, so a partly-read group says which part.
            if (!readersByEvent.has(r.event_id)) readersByEvent.set(r.event_id, []);
            readersByEvent.get(r.event_id).push(r.agent_id);
          }
          if (readerId && r.agent_id === readerId && r.read) readByReader.add(r.event_id);
        }
      } catch (e) {
        console.error('[fleet] recipient read-state query failed:', e.message);
      }
    }

    return rows.map(e => ({
      ...e,
      // With a reader, "read" is that reader's own state. With none (the sender's
      // view), it is whether every recipient has read it — the full-bar case of
      // the fractional receipt.
      read: readerId
        ? readByReader.has(e.id)
        : e.recipients.length > 0 && (readCounts.get(e.id) || 0) >= e.recipients.length,
      readBy: readCounts.get(e.id) || 0,
      readers: readersByEvent.get(e.id) || [],
      recipientCount: e.recipients.length,
      fromLabel: agentMap[e.from] || (e.from ? e.from.substring(0, 8) : ''),
      toLabels: e.recipients.map(id => agentMap[id] || id.substring(0, 8)),
    }));
  }

  // Fetch one agent's thread (events where it is sender OR recipient) as a
  // UNION of two indexed scans instead of `(from_id=? OR to_id=?)`. The OR
  // forces SQLite into a MULTI-INDEX-OR + temp-btree sort that measured ~10×
  // slower (890ms → 80ms for a wide-window, no-type-filter read). Each branch
  // hits idx_events_from / idx_events_to; UNION (not UNION ALL) dedupes the
  // from==to==agent row by full-row identity (id is unique). Handles the four
  // shapes the callers need: timestamp range, afterId, beforeId, plain.
  // Returns rows in the same order/orientation the old inline query did.
  // `filterSql` is the caller's message filter compiled against the `events`
  // alias. It belongs in `tail` with the type and time bounds for one reason:
  // everything in `tail` is applied before `LIMIT`, and a filter applied after
  // it turns a page budget into a silent cut. See message-filter-sql.mjs.
  _queryAgentEventsForSearch({ agent, types = null, excludeTypes = null, sinceTs = null, untilTs = null, afterId = 0, beforeId = null, limit = 200, filterSql = null, excludeToolActivity = false, sentOnly = false, distinctTask = false, excludeTaskIds = null }) {
    // Aliased back to the bare names the outer UNION and hydrateEvents expect.
    // Qualifying is required, not tidiness: the received branch joins
    // `recipients`, which has its own `timestamp`, and an unqualified one there
    // is an "ambiguous column name" error at prepare time.
    const cols = `events.id as id, events.type as type, events.timestamp as timestamp, `
      + `events.from_id as "from", events.text as text, events.metadata as metadata, `
      + `events.task_id as task_id, events.agent_id as agent_id, ${FleetStore._TO_JSON('events')}`;
    const tail = [];
    const tailParams = [];
    // Every predicate is qualified with `events.` because the received branch
    // joins `recipients`, which carries its own `timestamp` — unqualified it is
    // an ambiguous column, and the sent branch reads the same either way.
    const typeList = types && types.length ? [...new Set(types)] : null;
    if (typeList) { tail.push(`events.type IN (${typeList.map(() => '?').join(',')})`); tailParams.push(...typeList); }
    // Everything after the type term, for a branch that tests type itself.
    const restAt = tail.length;
    const restParamsAt = tailParams.length;
    if (distinctTask) {
      tail.push("events.task_id IS NOT NULL AND events.task_id != ''");
      if (excludeTaskIds?.length) {
        tail.push(`events.task_id NOT IN (${excludeTaskIds.map(() => '?').join(',')})`);
        tailParams.push(...excludeTaskIds);
      }
    }
    if (excludeTypes && excludeTypes.length) { tail.push(`events.type NOT IN (${excludeTypes.map(() => '?').join(',')})`); tailParams.push(...excludeTypes); }
    // A tool call and an agent's own terminal prose are the SAME event type, so
    // a caller that wants the conversation cannot say so with a type list. This
    // predicate is the only thing that separates them, and it has to be on
    // EVERY event path the search takes: a thread read reaches this one, not
    // the generic branch, which is how the first attempt looked implemented and
    // changed nothing.
    if (excludeToolActivity) { tail.push(`(events.type != 'activity' OR json_extract(events.metadata, '$.tool') = '_text')`); }
    if (filterSql) { tail.push(`(${filterSql.sql})`); tailParams.push(...filterSql.params); }
    let order;
    let recvOrder;
    // `id` is the deterministic tiebreaker on equal timestamps — without it the
    // page boundary at LIMIT is nondeterministic (the old OR query had this
    // latent bug; the UNION makes it visible, so fix it here).
    if (sinceTs || untilTs) {
      if (sinceTs) { tail.push('events.timestamp > ?'); tailParams.push(sinceTs); }
      if (untilTs) { tail.push('events.timestamp <= ?'); tailParams.push(untilTs); }
      order = 'timestamp ASC, id ASC';
      recvOrder = 'r.timestamp ASC, r.event_id ASC';
    } else if (afterId) {
      tail.push('events.id > ?'); tailParams.push(afterId);
      order = 'id ASC';
      // `recipients` has no (agent_id, event_id) index, but ids and timestamps
      // are both assigned at insert, so walking idx_recipients_agent_ts forward
      // is the same order — and it is an index walk rather than a sort.
      recvOrder = 'r.timestamp ASC, r.event_id ASC';
    } else if (beforeId) {
      tail.push('events.id < ?'); tailParams.push(beforeId);
      order = 'id DESC';
      recvOrder = 'r.timestamp DESC, r.event_id DESC';
    } else {
      // Newest, like every other history read here. ASC took the OLDEST `limit`
      // of this agent's whole traffic, and searchAll's JS sort below cannot
      // recover rows the SQL never fetched — so an uncursored thread() over a
      // busy id returned ancient rows and dropped the recent ones silently.
      order = 'timestamp DESC, id DESC';
      recvOrder = 'r.timestamp DESC, r.event_id DESC';
    }
    const tailSql = tail.length ? ' AND ' + tail.join(' AND ') : '';
    const restTail = tail.slice(restAt);
    const restTailSql = restTail.length ? ' AND ' + restTail.join(' AND ') : '';
    const restTailParams = tailParams.slice(restParamsAt);
    // `agent` is ONE id. A set is served by calling this method once per id and
    // merging in JS, at the call site in searchAll. That looks like a fan-out
    // defect and is not — DO NOT rewrite it as `IN (...)`. It has now been tried
    // twice and measured on the live testing server both times:
    //
    //   ids          1        2        3        20       60      150      435
    //   per-id     351ms     --       --      543ms     3.8s    10.2s    37.5s
    //   IN (...)   335ms   1897ms  timeout  timeout  timeout  timeout  timeout
    //
    // The cliff sits exactly where `IN` takes over — one id keeps `= ?` and is
    // unchanged — so it is the shape, not the corpus.
    //
    // Why: `from_id = ?` walks idx_events_from, which is (from_id, timestamp
    // DESC), in the order ORDER BY already wants, and stops at LIMIT, reading
    // ~limit rows. `from_id IN (...)` cannot walk one range; to produce a global
    // timestamp order across many ranges SQLite materialises the matching rows
    // and sorts them, and on a store this size where a busy id has 100k+ events
    // that is a large fraction of every filtered agent's history. N small
    // ordered walks beat one big sort.
    //
    // Size, with a date on it, because the figure moves and the argument gets
    // stronger as it does: 2.7 GB when the scan reasoning was first written,
    // **13.09 GB on 2026-09-12**, **19.7 GB on 2026-09-19** with 5,515,168
    // events over 61,752 agents. Each note was true when written and understated
    // its own case within a fortnight. Measure again rather than trusting the
    // latest number; the point is the shape, and the shape worsens.
    //
    // THE TABLE ABOVE DID NOT REPRODUCE on 2026-09-19, in both directions, and
    // nobody should act on either row without re-measuring. On the live store,
    // `SELECT id, timestamp FROM events WHERE from_id … ORDER BY timestamp DESC
    // LIMIT 50` over the 356 ids `tlda` resolves to:
    //
    //   ids          1       20       60      150      356
    //   per-id     0.6ms   23.6ms   44.4ms   98.2ms   193.6ms
    //   IN (...)   0.1ms    0.6ms    0.7ms    0.9ms     2.2ms
    //
    // So per-id did not reach 37.5s, and `IN` did not time out at three ids —
    // it was 88x FASTER at 356. That is a simplified query: no type or date
    // terms, no join, no post-filter, and possibly a warmer cache than the
    // original run had. It is therefore NOT a result that licenses the rewrite
    // this comment forbids. What it does establish is that the measurement the
    // prohibition rests on no longer describes this store, so the rule is
    // currently unevidenced rather than wrong. Re-measure with the real query
    // before trusting it in either direction.
    //
    // A local corpus will NOT show this: 174k events over 435 agents sorts
    // cheaply and reported 1262ms -> 336ms, which is a true measurement of an
    // unrepresentative corpus. Measure query-shape changes here on the real
    // store before landing them.
    //
    // And note what that can and cannot mean here, because the obvious reading
    // is unsatisfiable and an unsatisfiable rule gets dropped along with the
    // real one. `testing` accepts only canonical `main`, so a change in this
    // path CANNOT be measured on the box before it lands -- there is nowhere to
    // deploy it to. So "measure before landing" here means: land only against
    // real-store evidence THAT ALREADY EXISTS, such as the table above, or a
    // shape previously measured on it. It does not mean measure the new thing
    // first, which is impossible, and it does not mean a local benchmark will
    // do, which is how this was got wrong the first time.
    //
    // The per-id cost is still real and `project:tlda` (435 agents carry that
    // label) is still bad. A fix has to keep each branch index-ordered while
    // avoiding N round trips; this is not that fix.
    const agentIds = [...new Set(Array.isArray(agent) ? agent : [agent])];
    // recipients.timestamp is copied from its event. Bound the driving index
    // as well as the joined row; an events-only bound walks all old mail first.
    const receivedBounds = [];
    const receivedParams = [];
    if (sinceTs) { receivedBounds.push('r.timestamp > ?'); receivedParams.push(sinceTs); }
    if (untilTs) { receivedBounds.push('r.timestamp <= ?'); receivedParams.push(untilTs); }
    const receivedSql = receivedBounds.length ? ' AND ' + receivedBounds.join(' AND ') : '';
    // Each branch names the index that drives it. With a type term and a
    // compiled filter in `tail`, SQLite's planner preferred idx_events_type_id
    // for the received branch -- every `chat` event in the store, probed for a
    // recipient row and then sorted -- and idx_events_from for the received
    // branch of a `from:` filter, which sorted the whole of the sender's
    // history before LIMIT (EXPLAIN QUERY PLAN for `type:chat & involving:
    // skip` and `from: skip & type:chat`, 2026-11-15). Both walks are
    // index-ordered by construction, so pinning them keeps the read to about
    // `limit` rows of the one agent's traffic.
    //
    // With a type list, the sent walk is one branch per type on
    // idx_events_from_type_ts(from_id, type, timestamp DESC, id DESC), each
    // `type = ?` and stopping at the page. On idx_events_from a type the sender
    // rarely wrote walked all of that sender's events to fill it; and
    // `type IN (...)` on the type index cannot come back in timestamp order, so
    // SQLite sorts every row it matched (USE TEMP B-TREE FOR ORDER BY). Where a
    // populated store has not had the attended build yet, the old walk stands.
    const perType = typeList && this._hasIndex('idx_events_from_type_ts');
    const sentBranch = perType
      ? typeList.map(() => `SELECT * FROM (SELECT ${cols} FROM events INDEXED BY idx_events_from_type_ts WHERE from_id = ? AND events.type = ?${restTailSql} ORDER BY ${order} LIMIT ?)`).join(' UNION ')
      : `SELECT * FROM (SELECT ${cols} FROM events INDEXED BY idx_events_from WHERE from_id = ?${tailSql} ORDER BY ${order} LIMIT ?)`;
    const sentParams = perType
      ? typeList.flatMap(type => [agentIds[0], type, ...restTailParams, limit])
      : [agentIds[0], ...tailParams, limit];
    // `events.id IN (SELECT event_id FROM recipients WHERE agent_id = ?)` had no
    // bound on the subquery, so SQLite materialized EVERY id the agent had ever
    // received (110,759 for fleet:skip), probed `events` by rowid once per id
    // across the events table (13.09 GB on 2026-09-12), temp-b-tree sorted the
    // result, and only then applied the LIMIT. All of that is paid before the
    // limit, so the cost was the same
    // whatever the answer was — one measured call took 39.4s to return 0 rows.
    //
    // Joining instead lets SQLite drive from idx_recipients_agent_ts in the
    // order we already want and stop at `limit`: no id set, no temp sort, and it
    // reads ~limit rows rather than the agent's whole history. Ordering on the
    // recipients columns is what keeps it index-ordered — that is what the
    // event timestamp is doing in that table, per queryChatHistory's note.
    // CROSS JOIN fixes the loop order: recipients outside, walked on
    // idx_recipients_agent_ts, events probed by rowid inside.
    const receivedBranch = `SELECT * FROM (SELECT ${cols} FROM recipients r INDEXED BY idx_recipients_agent_ts
      CROSS JOIN events ON r.event_id = events.id
      WHERE r.agent_id = ?${receivedSql}${tailSql}
      ORDER BY ${recvOrder} LIMIT ?)`;
    // A sender-only filter (`from:X & ...`) can match nothing X received, so
    // the received walk is skipped rather than run to exhaustion.
    const sql = sentOnly
      ? `SELECT * FROM (${sentBranch}) ORDER BY ${order} LIMIT ?`
      : `SELECT * FROM (${sentBranch} UNION ${receivedBranch}) ORDER BY ${order} LIMIT ?`;
    const params = sentOnly
      ? [...sentParams, limit]
      : [...sentParams, agentIds[0], ...receivedParams, ...tailParams, limit, limit];
    const rows = this.db.prepare(sql).all(...params);
    if (beforeId) rows.reverse();
    return FleetStore.hydrateEvents(rows);
  }

  /**
   * The events of a conversation BETWEEN two agent sets, as SQL.
   *
   * `A <> B` desugars to `(from:A & to:B) | (from:B & to:A)`
   * (`desugarMessageFilter`), and that pair test used to be applied in JS after
   * the store had already limited — so a page of N taken over one participant's
   * whole traffic could contain none of the pair's messages and the read
   * returned empty while the conversation was sitting right there. Measured on
   * the deployed box: `thread(agent: app-lockup, page_size: 5)` returned 0 of 4,
   * and the same read at 400 returned all of them.
   *
   * A limit only means something once the constraint that defines the result is
   * inside the query, so both directions are their own branch here, each
   * bounded on its own index the way the sent/received union already is. The
   * participants' own terminal speech is a third branch, for the same reason.
   */
  _queryPairEventsForSearch({ aIds, bIds, types = null, excludeTypes = null, sinceTs = null, untilTs = null, limit = 200, excludeToolActivity = false, distinctTask = false, excludeTaskIds = null }) {
    const a = [...new Set(aIds || [])];
    const b = [...new Set(bIds || [])];
    if (!a.length || !b.length) return [];
    const cols = `events.id as id, events.type as type, events.timestamp as timestamp, `
      + `events.from_id as "from", events.text as text, events.metadata as metadata, `
      + `events.task_id as task_id, events.agent_id as agent_id, ${FleetStore._TO_JSON('events')}`;
    const tail = [];
    const tailParams = [];
    const typeList = types && types.length ? [...new Set(types)] : null;
    if (typeList) { tail.push(`events.type IN (${typeList.map(() => '?').join(',')})`); tailParams.push(...typeList); }
    // Everything after the type term, for a branch that tests type itself.
    const restAt = tail.length;
    const restParamsAt = tailParams.length;
    if (distinctTask) {
      tail.push("events.task_id IS NOT NULL AND events.task_id != ''");
      if (excludeTaskIds?.length) {
        tail.push(`events.task_id NOT IN (${excludeTaskIds.map(() => '?').join(',')})`);
        tailParams.push(...excludeTaskIds);
      }
    }
    if (excludeTypes && excludeTypes.length) { tail.push(`events.type NOT IN (${excludeTypes.map(() => '?').join(',')})`); tailParams.push(...excludeTypes); }
    // A tool call and an agent's own terminal prose are the SAME event type, so
    // a caller that wants the conversation cannot say so with a type list. This
    // predicate is the only thing that separates them, and it has to be on
    // EVERY event path the search takes: a thread read reaches this one, not
    // the generic branch, which is how the first attempt looked implemented and
    // changed nothing.
    if (excludeToolActivity) { tail.push(`(events.type != 'activity' OR json_extract(events.metadata, '$.tool') = '_text')`); }
    if (sinceTs) { tail.push('events.timestamp > ?'); tailParams.push(sinceTs); }
    if (untilTs) { tail.push('events.timestamp <= ?'); tailParams.push(untilTs); }
    const tailSql = tail.length ? ' AND ' + tail.join(' AND ') : '';
    const restTail = tail.slice(restAt);
    const restTailSql = restTail.length ? ' AND ' + restTail.join(' AND ') : '';
    const restTailParams = tailParams.slice(restParamsAt);
    const ph = (n) => n.map(() => '?').join(',');
    // A time-bounded read pages forward from its oldest matching row. The LIMIT
    // must therefore run in ascending order: sorting after this query cannot
    // recover older rows that a descending LIMIT already discarded. An
    // unbounded read still returns the most recent page.
    const order = sinceTs || untilTs ? 'ASC' : 'DESC';
    const receivedBounds = [];
    const receivedParams = [];
    if (sinceTs) { receivedBounds.push('r.timestamp > ?'); receivedParams.push(sinceTs); }
    if (untilTs) { receivedBounds.push('r.timestamp <= ?'); receivedParams.push(untilTs); }
    const receivedSql = receivedBounds.length ? ' AND ' + receivedBounds.join(' AND ') : '';
    // Each direction of the conversation, X -> Y, can be read from either end:
    // walking X's sent mail for a Y recipient, or Y's received mail for an X
    // sender. Both walks are index-ordered and stop at LIMIT once they have a
    // page, but when the pair said little to each other neither finds one, and
    // the walk runs to the end of its agent's history. So the walk belongs on
    // the quieter end. This used to drive both directions from the first
    // party's ids -- `skip <> X` walked everything Skip ever sent and everything
    // he was ever sent -- and read the terminal branch with `from_id IN (...)
    // AND type = 'activity'`, which SQLite served from idx_events_type: every
    // activity row in the store, sorted (EXPLAIN QUERY PLAN, 2026-11-15).
    //
    // One branch per id, each on the index it walks, because `IN (...)` over a
    // multi-id range cannot come back in timestamp order without a sort of
    // every row it matched (see _queryAgentEventsForSearch).
    //
    // The volume probe reads at most VOLUME_PROBE entries of a covering index,
    // so it is bounded however busy the agent is; past the cap both ends count
    // as equally busy and the end with fewer ids is walked.
    //
    // idx_events_from_type_ts does not make the probe redundant. A direction
    // branch still carries a recipient test (`EXISTS ... rc.agent_id IN`) that
    // no events index contains, so a sent walk on (from_id, type) stops at the
    // page only if the sender wrote that many rows of the type TO the other
    // party; from a busy sender who rarely did, it reads every row of that type
    // they sent. The terminal branch below has no such test and is bounded by the
    // new index alone.
    const VOLUME_PROBE = 20_000;
    const sentVolume = this.db.prepare(
      `SELECT count(*) AS n FROM (SELECT 1 FROM events INDEXED BY idx_events_from WHERE from_id = ? LIMIT ${VOLUME_PROBE})`);
    const receivedVolume = this.db.prepare(
      `SELECT count(*) AS n FROM (SELECT 1 FROM recipients INDEXED BY idx_recipients_agent_ts WHERE agent_id = ? LIMIT ${VOLUME_PROBE})`);
    const volumes = new Map();
    const volumeOf = (stmt, id) => {
      const key = `${stmt === sentVolume ? 's' : 'r'}:${id}`;
      if (!volumes.has(key)) volumes.set(key, stmt.get(id).n);
      return volumes.get(key);
    };
    const branches = [];
    const params = [];
    // Sender-and-type walks go one branch per type on idx_events_from_type_ts
    // when the store has it; see _queryAgentEventsForSearch.
    const fromType = this._hasIndex('idx_events_from_type_ts');
    const sentBranch = (from, to) => {
      if (fromType && typeList) {
        for (const type of typeList) {
          branches.push(`SELECT * FROM (SELECT ${cols} FROM events INDEXED BY idx_events_from_type_ts
      WHERE events.from_id = ? AND events.type = ?
        AND EXISTS (SELECT 1 FROM recipients rc
          WHERE rc.event_id = events.id AND rc.agent_id IN (${ph(to)}))${restTailSql}
      ORDER BY events.timestamp ${order}, events.id ${order} LIMIT ?)`);
          params.push(from, type, ...to, ...restTailParams, limit);
        }
        return;
      }
      branches.push(`SELECT * FROM (SELECT ${cols} FROM events INDEXED BY idx_events_from
      WHERE events.from_id = ?
        AND EXISTS (SELECT 1 FROM recipients rc
          WHERE rc.event_id = events.id AND rc.agent_id IN (${ph(to)}))${tailSql}
      ORDER BY events.timestamp ${order}, events.id ${order} LIMIT ?)`);
      params.push(from, ...to, ...tailParams, limit);
    };
    const receivedBranch = (to, from) => {
      branches.push(`SELECT * FROM (SELECT ${cols} FROM recipients r INDEXED BY idx_recipients_agent_ts
      CROSS JOIN events ON r.event_id = events.id
      WHERE r.agent_id = ? AND events.from_id IN (${ph(from)})${receivedSql}${tailSql}
      ORDER BY r.timestamp ${order}, r.event_id ${order} LIMIT ?)`);
      params.push(to, ...from, ...receivedParams, ...tailParams, limit);
    };
    const direction = (from, to) => {
      const sent = from.reduce((n, id) => n + volumeOf(sentVolume, id), 0);
      const received = to.reduce((n, id) => n + volumeOf(receivedVolume, id), 0);
      if (sent < received || (sent === received && from.length <= to.length)) {
        for (const id of from) sentBranch(id, to);
      } else {
        for (const id of to) receivedBranch(id, from);
      }
    };
    direction(a, b);
    direction(b, a);
    // Each participant's own terminal speech, which is addressed to its author
    // rather than to the other party (see `between` in desugarMessageFilter).
    // Walked per participant on idx_events_from_type_ts, which seeks
    // (from_id, 'activity') and stops at the page. On idx_events_from this
    // branch read every event the participant ever wrote looking for activity
    // rows: 12.3-20.9 s for `skip <> X` on the iMac store, returning 0 rows
    // (2026-11-15). A type list without `activity`, or an exclusion of it,
    // can match nothing here, so the branch is not run.
    const participants = [...new Set([...a, ...b])];
    const wantsActivity = (!typeList || typeList.includes('activity')) && !(excludeTypes || []).includes('activity');
    const isHumanStmt = !fromType ? this.db.prepare('SELECT human FROM agents WHERE id = ?') : null;
    for (const id of wantsActivity ? participants : []) {
      if (fromType) {
        branches.push(`SELECT * FROM (SELECT ${cols} FROM events INDEXED BY idx_events_from_type_ts
      WHERE events.from_id = ? AND events.type = 'activity'${restTailSql}
      ORDER BY events.timestamp ${order}, events.id ${order} LIMIT ?)`);
        params.push(id, ...restTailParams, limit);
        continue;
      }
      if (isHumanStmt?.get(id)?.human) continue;
      branches.push(`SELECT * FROM (SELECT ${cols} FROM events INDEXED BY idx_events_from
      WHERE events.from_id = ? AND events.type = 'activity'${tailSql}
      ORDER BY events.timestamp ${order}, events.id ${order} LIMIT ?)`);
      params.push(id, ...tailParams, limit);
    }
    const sql = `SELECT * FROM (${branches.join(' UNION ')})
      ORDER BY timestamp ${order}, id ${order} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit);
    return FleetStore.hydrateEvents(rows);
  }

  // ---- Session entry indexing (JSONL text for unified search) ----

  async insertSessionEntries(entries) {
    if (!entries?.length) return { inserted: 0 };
    const sql = `
      INSERT OR IGNORE INTO session_entries (agent_id, session_id, role, timestamp, text)
      VALUES (?, ?, ?, ?, ?)
    `;
    const ops = [];
    for (const e of entries) {
      if (!e.timestamp) continue;
      const text = e.text?.length > 5000 ? e.text.slice(0, 5000) : e.text;
      ops.push({ stmtOrSql: sql, params: [e.agent_id, e.session_id, e.role, e.timestamp, text] });
    }
    if (!ops.length) return { inserted: 0 };
    const results = await this._wBatchAwait(ops);
    return { inserted: results.reduce((sum, r) => sum + (r.changes || 0), 0) };
  }

  async backfillSessionEntries(projectsDir) {
    let dirs;
    try { dirs = fs.readdirSync(projectsDir); } catch { return { indexed: 0, skipped: 0 }; }

    const allFiles = [];
    let skipped = 0;
    for (const dir of dirs) {
      const dirPath = path.join(projectsDir, dir);
      let files;
      try { files = fs.readdirSync(dirPath); } catch { continue; }
      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue;
        const sessionId = file.slice(0, -6);
        if (this._hasSessionEntries.get(sessionId)) {
          skipped++;
          continue;
        }
        allFiles.push({ filePath: path.join(dirPath, file), sessionId });
      }
    }

    const insertSessionSql = `
      INSERT OR IGNORE INTO session_entries (agent_id, session_id, role, timestamp, text)
      VALUES (?, ?, ?, ?, ?)
    `;
    let totalIndexed = 0;
    for (const { filePath, sessionId } of allFiles) {
      const agentId = 'unknown';
      let content;
      try { content = await fs.promises.readFile(filePath, 'utf8'); } catch { continue; }
      const entries = [];
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (parsed.type !== 'user' && parsed.type !== 'assistant') continue;
        const ts = parsed.timestamp || parsed.message?.timestamp || parsed.snapshot?.timestamp || null;
        if (!ts) continue;
        const c = parsed.message?.content;
        let text = '';
        if (typeof c === 'string') text = c;
        else if (Array.isArray(c)) text = c.filter(x => x?.type === 'text').map(x => x.text).join('\n');
        if (!text || text.length < 3) continue;
        entries.push({ agentId, sessionId, role: parsed.type, timestamp: ts, text });
      }
      if (entries.length > 0) {
        await this._wBatchAwait(entries.map(e => {
          const t = e.text.length > 5000 ? e.text.slice(0, 5000) : e.text;
          return { stmtOrSql: insertSessionSql, params: [e.agentId, e.sessionId, e.role, e.timestamp, t] };
        }));
        totalIndexed++;
      }
      await new Promise(r => setImmediate(r));
    }
    return { indexed: totalIndexed, skipped: skipped + allFiles.length - totalIndexed };
  }

  // Unified search across fleet events (events_fts) and session JSONL text (session_entries_fts).
  // Resolve a typed name atom or lineage to fleet ids. Friendly names are
  // matched verbatim; lineage expansion comes from the stack table, never from
  // decomposing a name.
  resolveAgentQuery(fragment) {
    return this.resolveAgentSelector({ fragment });
  }

  _lineageStackIds(lineageId) {
    return this.db.prepare(`
      SELECT fleet_id, MIN(stack_index) AS stack_index, MAX(entered_at) AS entered_at
      FROM lineage_stack_entries WHERE lineage_id = ?
      GROUP BY fleet_id
      ORDER BY CASE WHEN MAX(active) = 1 THEN 0 ELSE 1 END, stack_index, entered_at DESC
    `).all(lineageId).map(row => row.fleet_id);
  }

  // `idx_session_entries_ts` is built out of band by
  // bin/build-session-history-index.mjs, not in the boot-path index block, so a
  // database can legitimately be without it. `INDEXED BY` a missing index is a
  // hard SQLite error rather than a slower plan, so anything naming it has to
  // ask first. idx_events_from_type_ts is in the same position on a populated
  // store. Presence is remembered, absence is not: an index is not dropped
  // under a running store, but the attended build adds one under a running
  // search child, which should start using it without a restart. The absent
  // check is one sqlite_master lookup.
  _hasIndex(name) {
    this._indexPresence = this._indexPresence || new Set();
    if (this._indexPresence.has(name)) return true;
    const present = !!this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND name = ?"
    ).get(name);
    if (present) this._indexPresence.add(name);
    return present;
  }

  // A name binds at the point of use. `resolveAgentSpans` is the primitive: it
  // answers not "who is this name" but "who was this name, and when" — one
  // entry per interval over which the fragment named one agent.
  //
  // An entry with a null `from_ts` and a null `to_ts` is UNCONDITIONAL: an id
  // names the same agent at every instant, and so do a lineage stack entry and
  // a label. A NAME does not, so it contributes one bounded entry per
  // `name_history` row, [from_ts, to_ts), `to_ts` null meaning still current.
  //
  // `resolveAgentSelector` below flattens this to the distinct ids, which is
  // the CANDIDATE set for the SQL prefilter — everyone the name ever pointed
  // at. That set is deliberately broad; what narrows it to the agent holding
  // the name when a particular message was sent is the span test, applied
  // where a row and its timestamp are both in hand. Resolving to a flat id set
  // and stopping there is dynamic scope: it blends every holder of the name
  // into one answer with nothing to tell them apart.
  //
  // Names match EXACTLY, case-insensitively. Completing a fragment to a whole
  // name is the picker's job, and it does it before the query is submitted.
  // Matching exactly is also what makes this an indexed seek rather than two
  // leading-wildcard scans of every agent and every name the fleet has used.
  resolveAgentSpans(selector) {
    selector = typeof selector === 'string' ? { fragment: selector } : (selector || {});
    const baseFragment = (selector.fragment || '').trim().toLowerCase();
    if (!baseFragment) return [];
    // An exact match against a lineage name puts that lineage's stack first, but
    // it does NOT stand in for the rest of the resolution. A lineage that still
    // has occupants used to return here, which meant a name resolved to whoever
    // holds it NOW and to nobody who held it before: `chief` found only the
    // current chief, and a read of the previous chief's whole day came back zero
    // — a zero indistinguishable from an empty world, which is the failure this
    // resolver exists to prevent. Membership is not current occupancy; a name is
    // a pointer, and reading history through it has to reach everyone it ever
    // pointed at. Row rendering carries the period name and the durable id, so
    // which era a row belongs to is visible in the result.
    //
    // An emptied lineage was the earlier version of the same bug: it swallowed
    // the name and returned [], so `from:skip` resolved to nothing.
    const lineage = this.getLineage(selector.fragment)
    const stackIds = lineage ? this._lineageStackIds(lineage.id) : [];
    // A positional or ranged selector — `*chief[2]` — counts occupants of the
    // seat, so when the name has a stack it counts against the stack and only
    // the stack. Letting it run off the end into name-history matches would
    // silently answer a different question than the one the index asked.
    if (stackIds.length && (selector.position != null || selector.range)) {
      return selectAgentSpanRange(stackIds.map(id => ({ id, from_ts: null, to_ts: null })), selector);
    }
    const q = baseFragment;
    const idAliases = q.startsWith('fleet:') ? [q] : [q, `fleet:${q}`];
    const rows = this.db.prepare(`
      SELECT id, coalesce(last_seen, registered_at, '') AS seen_at,
             NULL AS from_ts, NULL AS to_ts FROM agents
        WHERE lower(id) IN (${idAliases.map(() => '?').join(',')})
      UNION ALL
      SELECT fleet_id AS id, coalesce(to_ts, from_ts, '') AS seen_at,
             from_ts, to_ts FROM name_history
        WHERE lower(friendly_name) = ?
      UNION ALL
      -- A named agent normally has an open span: the name_history triggers open
      -- one at register and on every rename, and the backfill seeded the agents
      -- that predate them. This branch covers an agent that both missed, which
      -- exact matching would otherwise lose where the old substring union found
      -- it. Bounded by the agent's own registration rather than unconditional,
      -- because an unconditional current-name match is the dynamic scope this
      -- method exists to remove.
      SELECT id, coalesce(last_seen, registered_at, '') AS seen_at,
             coalesce(registered_at, '') AS from_ts, NULL AS to_ts FROM agents
        WHERE lower(friendly_name) = ?
          AND NOT EXISTS (
            SELECT 1 FROM name_history nh
            WHERE nh.fleet_id = agents.id AND nh.to_ts IS NULL
          )
      UNION ALL
      SELECT agents.id, coalesce(agents.last_seen, agents.registered_at, '') AS seen_at,
             NULL AS from_ts, NULL AS to_ts
        FROM agents, json_each(CASE WHEN json_valid(agents.labels) THEN agents.labels ELSE '[]' END) AS label
        WHERE lower(label.value) = ?
    `).all(...idAliases, q, q, q);
    // Lineage stack first — its order is occupancy order, which is what a
    // positional selector counts against — then every id the name reached, most
    // recently seen first. Ordered here rather than in SQL because the sort key
    // belongs to the id while the rows are spans, and there are at most a
    // handful of either.
    const recency = new Map();
    for (const row of rows) {
      const seen = row.seen_at || '';
      if (!recency.has(row.id) || seen > recency.get(row.id)) recency.set(row.id, seen);
    }
    const order = [...stackIds, ...[...recency.keys()].sort((a, b) => {
      const byRecency = (recency.get(b) || '').localeCompare(recency.get(a) || '');
      return byRecency !== 0 ? byRecency : a.localeCompare(b);
    })];
    const spansById = new Map();
    for (const id of stackIds) spansById.set(id, [{ id, from_ts: null, to_ts: null }]);
    for (const row of rows) {
      const span = { id: row.id, from_ts: row.from_ts || null, to_ts: row.to_ts || null };
      const held = spansById.get(row.id);
      if (!held) { spansById.set(row.id, [span]); continue }
      // An unconditional entry covers every instant, so it absorbs the bounded
      // ones rather than sitting beside them: an id that is also a name is
      // still reachable at every timestamp through the id.
      if (held.some(s => s.from_ts === null && s.to_ts === null)) continue;
      if (span.from_ts === null && span.to_ts === null) { spansById.set(row.id, [span]); continue }
      if (held.some(s => s.from_ts === span.from_ts && s.to_ts === span.to_ts)) continue;
      held.push(span);
    }
    const ordered = [];
    const emitted = new Set();
    for (const id of order) {
      if (emitted.has(id)) continue;
      emitted.add(id);
      ordered.push(...(spansById.get(id) || []));
    }
    return selectAgentSpanRange(ordered, selector);
  }

  // Unchanged in shape and in order: the distinct ids a fragment reaches, most
  // recently seen first behind any lineage stack. This is the candidate set,
  // not the answer — see resolveAgentSpans for what makes it a superset.
  resolveAgentSelector(selector) {
    const spans = this.resolveAgentSpans(selector);
    return [...new Set(spans.map(span => span.id))];
  }

  // `messageFilterAst` is the caller's filter expression, desugared, with each
  // agent leaf carrying the spans it resolved to (`node.spans`) — who the name
  // pointed at, and when. Without it the filter runs in JS AFTER this method
  // has applied `limit`, so the page is spent on rows the filter is about to
  // discard and a short or empty result is indistinguishable from a quiet
  // world. With it, `limit` counts matching rows.
  //
  // It arrives as data, not as a compiled predicate or a callback, because this
  // method runs on the store's worker thread and everything reaching it crosses
  // `postMessage` — a function would not survive the trip.
  // A very common term costs what it MATCHES, not what it returns.
  //
  // Ranking has to score every match before it can pick the best ones, so
  // `the` — 480,286 matches on the live store — scores all of them to hand back
  // a page. Measured through the real search surface: 9,919ms, where a rare
  // term is under a second. Nothing about the page size changes that.
  //
  // The cure already existed and nobody reached it: a `since` bound becomes a
  // rowid range on the match side, and `the` over one day measured 15.83s ->
  // 0.07s on the same rows. It only ever applied when a caller thought to ask
  // for a window. This asks on their behalf when the term is dense enough to
  // need it.
  //
  // The probe decides when to window, and an auto-window with matches returns
  // them immediately with `autoWindowSince` (`older results: before <from>`)
  // instead of widening into a multi-second scan: on the live store,
  // `read back & from:skip` at limit 50 finds 25 rows in 7d in 84ms and timed
  // out widening to 90d (47s). Only an empty window widens (7d -> 90d ->
  // unbounded), so older-only terms still find their matches, and a follow-up
  // `before:` call anchors its own windows at `before`.
  static SEARCH_DENSE_TERM_PROBE = 20_001
  static SEARCH_AUTO_WINDOW_DAYS = [7, 90]

  searchAll(query, options = {}) {
    const { limit = 50, since = null, before = null, historyOnly, agentOnly, distinctTask = false, taskId = null, messageFilterAst = null } = options
    const astWindow = messageFilterAst ? conjunctiveTimeWindow(messageFilterAst) : {}
    const effectiveSince = astWindow.since && (!since || Date.parse(astWindow.since) > Date.parse(since))
      ? astWindow.since
      : since
    const effectiveBefore = astWindow.before && (!before || Date.parse(astWindow.before) < Date.parse(before))
      ? astWindow.before
      : before
    const runPass = (passOptions) => {
      if (!distinctTask || taskId) return this._searchAllOnce(query, passOptions)
      const historyLimit = Math.min(Math.max(Number(limit || 50) * 4, 200), 2000)
      const rawStats = { rawCount: 0 }
      const first = this._searchAllOnce(query, { ...passOptions, _rawStats: rawStats })
      if (first.length >= limit || rawStats.rawCount < historyLimit) return first
      const collected = [...first]
      const seenTasks = new Set(collected.map(r => r.task_id).filter(Boolean))
      for (let pass = 0; pass < 3 && collected.length < limit && seenTasks.size < 900; pass++) {
        rawStats.rawCount = 0
        const nextLimit = limit - collected.length
        const nextHistoryLimit = Math.min(Math.max(nextLimit * 4, 200), 2000)
        const more = this._searchAllOnce(query, {
          ...passOptions,
          limit: nextLimit,
          excludeTaskIds: [...seenTasks],
          _rawStats: rawStats,
        })
        for (const row of more) {
          if (row.task_id && !seenTasks.has(row.task_id)) {
            seenTasks.add(row.task_id)
            collected.push(row)
          }
        }
        if (rawStats.rawCount < nextHistoryLimit) break
      }
      return collected
        .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))
        .slice(0, limit)
    }
    // Only a text search with no lower window of its own. A history listing is
    // already ordered by an index and is not what this is for.
    const eligible = !effectiveSince && !historyOnly && !agentOnly && typeof query === 'string' && query.trim()
    if (!eligible || !this._termIsDense(query)) return runPass(options)

    const parsedBefore = effectiveBefore ? Date.parse(effectiveBefore) : NaN
    const anchorMs = Number.isFinite(parsedBefore) ? parsedBefore : Date.now()
    for (const days of FleetStore.SEARCH_AUTO_WINDOW_DAYS) {
      const from = new Date(anchorMs - days * 86400000).toISOString()
      const rows = runPass({ ...options, since: from })
      if (rows.length > 0) {
        Object.defineProperty(rows, 'autoWindowSince', { value: from, configurable: true })
        if (options._outMeta && typeof options._outMeta === 'object') {
          options._outMeta.autoWindowSince = from
        }
        return rows
      }
    }
    return runPass(options)
  }

  // Is this term dense enough that scoring every match is the cost? Bounded, so
  // it reads at most the probe size however common the term is — the answer is
  // "more than this many", which is all the decision needs.
  _termIsDense(query) {
    try {
      const ftsQuery = allTermFtsQuery(query)
      if (!ftsQuery) return false
      const configuredProbe = Number(process.env.TLDA_SEARCH_DENSE_TERM_PROBE)
      const probe = Number.isFinite(configuredProbe) && configuredProbe >= 1
        ? Math.floor(configuredProbe)
        : FleetStore.SEARCH_DENSE_TERM_PROBE
      const rows = this.db.prepare(
        `SELECT 1 FROM events_fts WHERE events_fts MATCH ? LIMIT ?`,
      ).all(ftsQuery, probe)
      return rows.length >= probe
    } catch {
      // A query this cannot parse is one the real search will report on.
      return false
    }
  }

  _searchAllOnce(query, { limit = 50, agent, taskId, taskCursor = null, agentSpans = null, role, type, types, since, before, agentOnly, historyOnly, eventOnly, fromOnly, between = null, messageFilterAst = null, excludeToolActivity = false, distinctTask = false, excludeTaskIds = null, _rawStats = null } = {}) {
    // A window written in the filter expression bounds the query like the
    // options do, so it reaches the full-text rowid bound below.
    if (messageFilterAst) {
      const window = conjunctiveTimeWindow(messageFilterAst)
      if (window.since && (!since || Date.parse(window.since) > Date.parse(since))) since = window.since
      if (window.before && (!before || Date.parse(window.before) < Date.parse(before))) before = window.before
    }
    const messageFilterSql = messageFilterAst
      ? messageFilterSqlCompiler(messageFilterAst, node => node.spans || [])
      : null;
    const textExpression = parseSearchTextExpression(query);
    const terms = textExpression ? collectTextExpressionTerms(textExpression, { includeNegated: true }) : ftsQueryTerms(query);
    const positiveTextTerms = textExpression ? collectTextExpressionTerms(textExpression) : [];
    const ftsQuery = textExpression
      ? anyTermFtsQuery(positiveTextTerms.join(' '))
      : allTermFtsQuery(query);
    // Phrase top-up query. The candidate pool below is FTS-rank-ordered, and
    // JS ranking's largest term bonus (+300) is exact-query containment — but
    // phrase matches scatter through FTS order, so a rank-cut pool drops most
    // of them (measured on the live store: 48/50 → 14/50 exact-phrase rows on
    // `drag chip` at a 10x pool). The top-up re-fetches up to a page of phrase
    // matches per branch so the bonus has something to rank. Single-term
    // queries need none (the bonus is uniform over an AND pool) and expression
    // queries narrow in JS instead. Four terms and up are excluded: trigram
    // phrase intersections grow with phrase length while exact long phrases
    // vanish, so past three words the top-up is all cost (measured: 1.4s for
    // a 7-word phrase, zero rows) and the containment bonus almost never fires.
    const topUpTerms = !textExpression ? ftsQueryTerms(query) : [];
    const phraseTopUpQuery = topUpTerms.length > 1 && topUpTerms.length <= 3 ? `"${topUpTerms.join(' ')}"` : null;
    const normalizedTopUpQuery = phraseTopUpQuery ? String(query || '').trim().toLowerCase() : null;
    // The pool may already hold a page of exact-phrase rows — a rare phrase,
    // or a small corpus — in which case the top-up can add nothing to the
    // page and is skipped. Counted the way the ranker counts it.
    const poolExactCount = (rows) => {
      if (!normalizedTopUpQuery) return limit;
      let n = 0;
      for (const row of rows) {
        if (String(row.text || '').toLowerCase().includes(normalizedTopUpQuery)) n++;
      }
      return n;
    };

    // Normalize agent to array for multi-ID lineage search
    const agentIds = Array.isArray(agent) ? agent : agent ? [agent] : [];
    const hasAgent = agentIds.length > 0;
    // `agentSpans` says WHEN each of those ids answered to the name the caller
    // searched. This is the path that carries no filter expression — a bare
    // name in the box, or `agentQuery` — so without it the same name would be
    // lexical through `from:` and dynamic here, which is the worse of the two
    // states: the answer would depend on how the query was phrased. Absent, an
    // id stands for itself at every instant, which is what an explicit
    // `fleet:` id means.
    const searchSpans = agentSpans?.length
      ? agentSpans
      : agentIds.map(id => ({ id, from_ts: null, to_ts: null }));
    const historyMode = historyOnly ?? agentOnly ?? false;
    const textExpressionOnly = !!textExpression && positiveTextTerms.length === 0;
    // No text to match on means this is a history listing, not a text search.
    // The FTS branch would build `MATCH ''` and SQLite raises `fts5: syntax
    // error near ""` straight at the caller — which is what a filter-only query
    // did whenever its agent names resolved to nothing.
    const effectiveHistoryMode = historyMode || textExpressionOnly || !ftsQuery;
    let eventTypes = Array.isArray(types) && types.length ? types : type ? [type] : null;
    const sessionRole = role === 'user' || role === 'assistant' ? role : null;
    if (role && !sessionRole) eventTypes = eventTypes || [role];
    const defaultEventTypes = ['chat', 'delegate', 'report', 'task_update', 'task_done'];
    const searchedEventTypes = eventTypes || (historyMode ? null : defaultEventTypes);
    const excludeNotificationAttempts = !eventTypes;
    const explicitActivitySearch = eventTypes?.includes('activity') || false;
    const includeEvents = !sessionRole;
    const sFilter = messageFilterSql?.sessions('s');
    // Session rows have no sender, recipients, or message id (`sFilter.sql === '0'`).
    // Skipping the branch when no session row can satisfy the filter avoids
    // scanning `session_entries_fts` to exhaustion (2-34 s on the 43.8 GB store)
    // for guaranteed-zero rows.
    const includeSessions = (!eventTypes || !!sessionRole)
      && !fromOnly
      && sFilter?.sql !== '0'
      && !filterExcludesSessions(messageFilterAst);
    const historyLimit = distinctTask ? Math.min(Math.max(Number(limit || 50) * 4, 200), 2000) : limit;
    const dedupeByTask = (rows) => {
      if (!distinctTask) return rows;
      const seen = new Set();
      return rows.filter(row => {
        if (!row.task_id || seen.has(row.task_id)) return false;
        seen.add(row.task_id);
        return true;
      });
    };
    // The FTS branches below materialize every candidate — join, recipients
    // subquery, full text, hydrate, JSON.parse — and JS ranking then keeps
    // `limit`. 100x headroom made a limit-100 search hydrate 10,000 rows per
    // branch on the live store (events 728–3169ms, sessions 254–4671ms quiet).
    // 10x keeps the ranking approximation while cutting that 10x; snippet is
    // attached afterwards to the page only (see attachSnippets below).
    const candidateLimit = Math.min(Math.max(Number(limit || 50) * 10, 200), 2000);

    // `idCol` is the events alias's id column: recipient membership is a row in
    // `recipients`, not a column on the event, so an agent matches as a
    // recipient when it appears in that event's recipient set — for one
    // recipient or for a whole group alike.
    function agentClause(fromCol, idCol, agentCol, tsCol) {
      const at = (col) => agentSpanPredicate(searchSpans, col, tsCol) || { sql: '0', params: [] };
      // `from:` semantics — restrict to messages the agent SENT (from_id only).
      if (fromOnly) {
        const sent = at(fromCol);
        return { clause: sent.sql, params: sent.params };
      }
      // The recipient probe reads the OUTER row's timestamp, correlated in: the
      // instant that decides which agent a name pointed at belongs to the
      // message, not to the recipients row.
      const sent = at(fromCol);
      const received = at('rc.agent_id');
      const owned = at(agentCol);
      return {
        clause: `(${sent.sql} OR EXISTS (SELECT 1 FROM recipients rc WHERE rc.event_id = ${idCol} AND ${received.sql}) OR ${owned.sql})`,
        params: [...sent.params, ...received.params, ...owned.params],
      };
    }
    function eventRowMatches(row) {
      if (excludeNotificationAttempts && row.type === 'notification_attempt') return false;
      if (searchedEventTypes && !searchedEventTypes.includes(row.type)) return false;
      // A tool call and an agent's own terminal prose are the SAME event type.
      // Both are `activity`; only `metadata.tool` separates them, so a caller
      // that wants the conversation without the tool traffic cannot say so with
      // a type list. This is the one predicate that can.
      if (excludeToolActivity && row.type === 'activity' && row.metadata?.tool !== '_text') return false;
      if (since && row.timestamp < since) return false;
      if (before && row.timestamp >= before) return false;
      if (hasAgent) {
        const named = (id) => agentSpansCover(searchSpans, id, row.timestamp);
        if (fromOnly) return named(row.from);
        return named(row.from)
          || (row.recipients || []).some(named)
          || named(row.agentId);
      }
      return true;
    }
    function sessionRowMatches(row) {
      if (sessionRole && row.role !== sessionRole) return false;
      if (since && row.timestamp < since) return false;
      if (before && row.timestamp >= before) return false;
      if (hasAgent && !agentSpansCover(searchSpans, row.agentId, row.timestamp)) return false;
      return true;
    }

    // FTS5 ignores a rowid constraint combined with MATCH when the constraint
    // is a single bound parameter (`rowid = ?`, or `IN (?)` which SQLite folds
    // to it): measured on the live store, both returned all 33,028 matches of
    // `"search"` instead of the one requested row, while a two-element bound
    // IN and any literal form filter correctly. Every IN + MATCH below pads a
    // lone id to a pair; the Map keys dedupe it.
    const paddedInIds = (ids) => (ids.length === 1 ? [ids[0], ids[0]] : ids);

    // The rowid bounds below are for a term with a long match list: they keep
    // FTS from walking matches outside the window. Computing them walks the
    // timestamp index over every row in the window -- about 8M rows for
    // `since:2026-08-01`, measured at 0.6-14.6s on the live store -- while
    // `bregman-duality` has 2,384 matches in all of history, read in 40ms.
    // When the match list is short next to the window, the candidate query
    // goes without the bounds. Its own timestamp clauses still filter every
    // candidate, so this changes the cost, not the rows.
    //
    // "Short" scales with the window: one id per 300 rows in it, at most
    // SEARCH_SHORT_MATCH_LIST. Unbounded, each match outside the window costs
    // a row lookup; bounded, each row in the window costs an index entry. On
    // the live store a one-day or one-week window with a few thousand matches
    // was 0.2s bounded and 0.3-0.7s unbounded, so a narrow window keeps its
    // bounds. The window's size is read from two timestamp-index seeks; ids
    // and timestamps disagree a little, which only moves this choice, never
    // the bounds or the rows.
    const shortMatchList = FleetStore.SEARCH_SHORT_MATCH_LIST;
    const matchListIsShort = (table, rowTable, tsIndex) => {
      if (shortMatchList < 0) return false;
      try {
        const firstIdFrom = ts => this.db.prepare(
          `SELECT id FROM ${rowTable} INDEXED BY ${tsIndex} WHERE timestamp >= ? ORDER BY timestamp LIMIT 1`
        ).get(ts)?.id;
        // Two scalar subqueries, not `SELECT min(id), max(id)`: together in one
        // select SQLite scans the table for them (0.7s on events); apart each
        // is one b-tree seek.
        const ends = this.db.prepare(
          `SELECT (SELECT min(id) FROM ${rowTable}) AS lo, (SELECT max(id) FROM ${rowTable}) AS hi`
        ).get();
        const lo = since ? firstIdFrom(since) : ends.lo;
        const hi = before ? (firstIdFrom(before) ?? ends.hi) : ends.hi;
        const cap = Math.min(shortMatchList, Math.floor(((hi ?? 0) - (lo ?? 0)) / 300));
        if (!(cap > 0)) return false;
        return this.db.prepare(
          `SELECT count(*) AS n FROM (SELECT 1 FROM ${table} WHERE ${table} MATCH ? LIMIT ?)`
        ).get(ftsQuery, cap + 1).n <= cap;
      } catch {
        return false;
      }
    };

    // Up to a page of rowids matching the whole query as a phrase, for the
    // top-up below. No ORDER BY: ranking happens in JS over pool + top-up, so
    // this stops at the first page of matches instead of ranking every phrase
    // occurrence. Fails soft — a missed top-up is pool-only ranking, never an
    // error.
    const phraseTopUpIds = (table, rowidClauses, rowidParams) => {
      if (!phraseTopUpQuery) return [];
      try {
        const where = [`${table} MATCH ?`, ...rowidClauses].join(' AND ');
        return this.db.prepare(
          `SELECT rowid FROM ${table} WHERE ${where} LIMIT ?`
        ).all(phraseTopUpQuery, ...rowidParams, limit).map(r => r.rowid);
      } catch {
        return [];
      }
    };

    // Snippets for the page only. The candidate queries above select NULL for
    // the snippet; this runs one rowid-IN lookup per source over the rows that
    // survived ranking, with the same MATCH and window the inline snippet used,
    // so the highlight is identical. FTS5 answers the IN + MATCH by lookup, not
    // by walking the posting list (measured: 35ms for a 100-row page over a
    // 100k-row trigram table where the inline shape paid ~1.8ms per row). A
    // survivor missing from the lookup — a concurrent write landing between
    // the two reads on a live store — falls back to the text head.
    const attachSnippets = (rows) => {
      if (!rows.length) return rows;
      const eventsTable = explicitActivitySearch ? 'activity_events_fts' : 'events_fts';
      const byTable = new Map();
      for (const row of rows) {
        const table = row.source === 'fleet' ? eventsTable : row.source === 'session' ? 'session_entries_fts' : null;
        if (table && row.id != null) {
          if (!byTable.has(table)) byTable.set(table, []);
          byTable.get(table).push(row.id);
        }
      }
      const snippets = new Map();
      for (const [table, ids] of byTable) {
        const inIds = paddedInIds(ids);
        const found = this.db.prepare(
          `SELECT rowid, snippet(${table}, 0, '<<', '>>', '...', 40) AS snippet FROM ${table} WHERE rowid IN (${inIds.map(() => '?').join(',')}) AND ${table} MATCH ?`
        ).all(...inIds, ftsQuery);
        for (const r of found) snippets.set(`${table}:${r.rowid}`, r.snippet);
      }
      for (const row of rows) {
        const table = row.source === 'fleet' ? eventsTable : row.source === 'session' ? 'session_entries_fts' : null;
        const raw = table ? snippets.get(`${table}:${row.id}`) : null;
        row.snippet = raw != null
          ? raw.replace(/<<(.*?)>>/g, '⟨⟨$1⟩⟩')
          : row.text?.slice(0, 120) ?? null;
      }
      return rows;
    };

    // 1. Fleet events
    let eventRows = [];
    if (includeEvents) {
      const pairRead = between?.a?.length && between?.b?.length;
      // Who sent every row this query can return, when that is known: the
      // `from:` term of the filter's top-level AND, or the `fromOnly` option.
      // Then the read is those senders' sent mail and nothing else -- not the
      // received mail of every id the filter mentions, which the filter would
      // reject row by row after reading it.
      const senderSpans = conjunctiveSenderSpans(messageFilterAst) || (fromOnly && hasAgent ? searchSpans : null);
      if (effectiveHistoryMode && !taskId && (pairRead || hasAgent)) {
        // A pair read is the whole result set, so it is one bounded query rather
        // than a union of each participant's traffic that something downstream
        // has to narrow. See _queryPairEventsForSearch for what that cost.
        const rows = pairRead
          ? this._queryPairEventsForSearch({
            aIds: between.a,
            bIds: between.b,
            types: eventTypes,
            excludeTypes: excludeNotificationAttempts ? ['notification_attempt'] : null,
            excludeToolActivity,
            sinceTs: since,
            untilTs: before,
            limit: historyLimit,
            distinctTask,
            excludeTaskIds,
          })
          // One ordered, indexed read per agent, merged here. Deliberate — see
          // the measurements in _queryAgentEventsForSearch before collapsing it
          // into a single `IN (...)` query; that has been tried twice and timed
          // out at three ids both times.
          //
          // One read per SPAN, not per id, and the span narrows the read's own
          // time bound. An agent that held the name for two hours is read over
          // those two hours, so the lexical narrowing happens inside the index
          // walk. Filtering afterwards instead would spend the page budget on
          // rows belonging to a different holder and hand back a short answer
          // with nothing to say what had been cut.
          : (senderSpans || searchSpans).flatMap(span => {
            const sinceTs = laterBound(since, span.from_ts);
            const untilTs = earlierBound(before, span.to_ts);
            if (sinceTs && untilTs && sinceTs >= untilTs) return [];
            return this._queryAgentEventsForSearch({
              agent: span.id,
              types: eventTypes,
              excludeTypes: excludeNotificationAttempts ? ['notification_attempt'] : null,
              excludeToolActivity,
              sinceTs,
              untilTs,
              limit: historyLimit,
              filterSql: messageFilterSql?.events('events') || null,
              sentOnly: !!senderSpans,
              distinctTask,
              excludeTaskIds,
            });
          });
        const sortedAgentRows = rows.map(r => ({
          source: 'fleet',
          id: r.id,
          type: r.type,
          timestamp: r.timestamp,
          from: r.from,
          // `_queryAgentEventsForSearch` already hydrated these rows, so the
          // recipients are here and `to_json` is gone. Hydrating a second time
          // found no `to_json` and overwrote them with [] — which blanked the
          // recipient list on thread()'s main path and left `to:` nothing to
          // match even once it was reading the right field.
          recipients: r.recipients,
          text: r.text,
          agentId: r.agent_id,
          task_id: r.task_id ?? null,
          metadata: r.metadata ? JSON.parse(r.metadata) : null,
          snippet: r.text?.slice(0, 120),
          ftsRank: 0,
        })).filter(row => textMatchesSearchExpression(row, textExpression))
          // One walk per id: a message between two of the ids is read by both
          // the sender's walk and the recipient's, and is one row.
          .filter(function unseen(row) { return !this.has(row.id) && !!this.add(row.id) }, new Set())
          .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''));
        if (_rawStats) _rawStats.rawCount = sortedAgentRows.length;
        eventRows = dedupeByTask(sortedAgentRows).slice(0, limit);
      } else {
        const eClauses = [];
        const eParams = [];
        // Task identity, independent of current or previous owners, must bound
        // the query before LIMIT. The relation is recorded on task events.
        if (taskId) { eClauses.push('e.task_id = ?'); eParams.push(taskId); }
        if (taskId && taskCursor) {
          eClauses.push('(e.timestamp > ? OR (e.timestamp = ? AND e.id > ?))');
          eParams.push(taskCursor.timestamp, taskCursor.timestamp, taskCursor.id);
        }
        if (distinctTask) {
          eClauses.push("e.task_id IS NOT NULL AND e.task_id != ''");
          if (excludeTaskIds?.length) {
            eClauses.push(`e.task_id NOT IN (${excludeTaskIds.map(() => '?').join(',')})`);
            eParams.push(...excludeTaskIds);
          }
        }
        if (hasAgent) {
          const ac = agentClause('e.from_id', 'e.id', 'e.agent_id', 'e.timestamp');
          eClauses.push(ac.clause);
          eParams.push(...ac.params);
        }
        const nonTypeClauses = [...eClauses];
        const nonTypeParams = [...eParams];
        if (searchedEventTypes) {
          eClauses.push(`e.type IN (${searchedEventTypes.map(() => '?').join(',')})`);
          eParams.push(...searchedEventTypes);
        } else if (excludeNotificationAttempts) {
          eClauses.push('e.type != ?');
          eParams.push('notification_attempt');
          nonTypeClauses.push('e.type != ?');
          nonTypeParams.push('notification_attempt');
        }
        const pushTailClause = (sql, params = []) => {
          eClauses.push(sql);
          eParams.push(...params);
          nonTypeClauses.push(sql);
          nonTypeParams.push(...params);
        };
        if (excludeToolActivity) {
          pushTailClause(`(e.type != 'activity' OR json_extract(e.metadata, '$.tool') = '_text')`);
        }
        if (since) pushTailClause('e.timestamp >= ?', [since]);
        if (before) pushTailClause('e.timestamp < ?', [before]);
        // Before the LIMIT, for the same reason the type and time bounds are.
        const eFilter = messageFilterSql?.events('e');
        if (eFilter) pushTailClause(`(${eFilter.sql})`, eFilter.params);
        eParams.push(effectiveHistoryMode ? historyLimit : candidateLimit);
        const eventWhere = eClauses.length ? `WHERE ${eClauses.join(' AND ')}` : '';
        // A global history read still has type/time clauses. Those clauses made
        // SQLite choose a full scan + sort on the live corpus (61.1s for 20
        // rows) instead of walking the existing recency index. Agent-scoped
        // reads retain their dedicated sender/recipient plans.
        //
        // When `searchedEventTypes` narrows the global history read (`type:task`
        // or `type:chat` with no agent), `e.type IN (...)` on `idx_events_type_id`
        // materialized every event of those types and temp-b-tree sorted them
        // (12.35s cold / 4.57s warm on the 43.8 GB store). One branch per type
        // on `idx_events_type(type, timestamp DESC)` walks each type in
        // timestamp order and stops at `historyLimit`.
        const perTypeHistory = effectiveHistoryMode
          && !taskId
          && !hasAgent
          && searchedEventTypes?.length > 0
          && !hasConjunctiveId(messageFilterAst)
          && this._hasIndex('idx_events_type');
        const historyTypeList = perTypeHistory ? [...new Set(searchedEventTypes)] : null;
        const nonTypeWhere = nonTypeClauses.length ? ` AND ${nonTypeClauses.join(' AND ')}` : '';
        const eventHistoryIndex = taskId ? 'INDEXED BY idx_events_task' : effectiveHistoryMode && !hasAgent && !eFilter ? 'INDEXED BY idx_events_ts' : '';
        // Task reads page forward, including the initial unbounded page, so
        // ownership transfers cannot strand the earlier part of the history.
        const eventHistoryOrder = taskId ? 'ASC' : 'DESC';
        const searchTable = explicitActivitySearch ? 'activity_events_fts' : 'events_fts';
        // Text-mode candidates carry no snippet: snippet() over the trigram
        // index per candidate row was the single biggest per-row cost, and the
        // page keeps at most `limit` of them. attachSnippets below computes the
        // same snippet for the survivors only.
        const snippetCol = effectiveHistoryMode ? 'substr(e.text, 1, 120) as snippet' : 'NULL as snippet';
        // A `since`/`before` bound cannot stop the FTS walk. The bound is tested
        // after the matched row is joined, so LIMIT no longer terminates the
        // scan: SQLite reads the term's entire posting list — 400,862 rows for
        // `the` on the live store — to discover the few hundred inside the
        // window. Unbounded, the same query stops at the first `limit` matches.
        // That is why a bound looks like it "turns the search into a scan"
        // while every EXPLAIN QUERY PLAN still reports an index seek.
        //
        // FTS5 does honour a rowid range, so the bound goes to the match side
        // as well, as min()/max() of id over exactly the rows the bound admits.
        // Those are a lower and an upper bound on every row this query can
        // return, so the result set is unchanged by construction — no
        // assumption that id and timestamp agree. Measured on the live store,
        // `the` over one day: events 15.83s -> 0.07s, sessions 8.41s -> 0.10s,
        // same rows.
        //
        // min() over the filtered set, NOT the id of its earliest row. The two
        // differ, because id is assigned at insert and timestamp is not, and
        // the second is not a lower bound: it drops in-window rows in 15 of 60
        // day-windows on this corpus, 2016 of them in the worst one.
        // When both `since` and `before` are present (including auto-window
        // continuation slices `[before - 7d, before)`), every admissible row
        // satisfies `timestamp >= since AND timestamp < before`. Intersecting
        // both bounds inside each subquery keeps `idx_events_ts` on the slice
        // instead of scanning `[0, before)` across the whole history (11.9s per
        // subquery on the 43.8 GB store).
        const eRowidClauses = [];
        // A sender-bounded range reads only that sender's rows, so it is cheap
        // whatever the window; the short-list choice below is for the rest.
        let boundsBySender = false;
        const eRowidParams = [];
        if (since || before) {
          const windowTsWhere = since && before
            ? 'timestamp >= ? AND timestamp < ?'
            : since
              ? 'timestamp >= ?'
              : 'timestamp < ?';
          const windowTsParams = since && before ? [since, before] : since ? [since] : [before];
          // A required sender also bounds every possible FTS result. Reading
          // that sender's timestamp index avoids aggregating everyone else's
          // events just to establish the rowid range. Keep all ids in the
          // resolved spans here; the full predicate still checks lexical dates.
          const boundSenders = [...new Set((senderSpans || []).map(span => span.id))];
          boundsBySender = boundSenders.length > 0;
          const boundIndex = boundSenders.length ? 'idx_events_from' : 'idx_events_ts';
          const boundWhere = boundSenders.length
            ? `from_id IN (${boundSenders.map(() => '?').join(',')}) AND ${windowTsWhere}`
            : windowTsWhere;
          const boundParams = [...boundSenders, ...windowTsParams];
          if (since) {
            eRowidClauses.push(`${searchTable}.rowid >= (SELECT min(id) FROM events INDEXED BY ${boundIndex} WHERE ${boundWhere})`);
            eRowidParams.push(...boundParams);
          }
          if (before) {
            eRowidClauses.push(`${searchTable}.rowid <= (SELECT max(id) FROM events INDEXED BY ${boundIndex} WHERE ${boundWhere})`);
            eRowidParams.push(...boundParams);
          }
        }
        const hasEventPreFilter = !effectiveHistoryMode && eClauses.length > 0;
        // The phrase top-up keeps the bounds: its LIMIT applies before the
        // window filter, so there they decide which rows come back.
        const eCandidateBounded = !!eRowidClauses.length && hasEventPreFilter && !perTypeHistory
          && (boundsBySender || !matchListIsShort(searchTable, 'events', 'idx_events_ts'));
        // The pool cut keeps the ORDER BY's head, so the head must look like
        // the JS ranking's verdict, not FTS rank alone: the ranker's type
        // bonuses (chat +90 over task_done +55) dwarf bm25 differences, and a
        // rank-cut pool drops chat rows the ranker would place top-20
        // (measured: a JS-#2 chat row at FTS position past 200, cut from the
        // page). This mirrors rankUnifiedSearchRows' type constants exactly —
        // source is uniform within a branch — so for single-term queries,
        // where the text bonuses are uniform over an AND pool, the pool order
        // IS the rank order and the cut keeps exactly the ranker's top rows.
        const eventBonusOrder = `CASE e.type WHEN 'chat' THEN 90 WHEN 'delegate' THEN 75 WHEN 'report' THEN 75 WHEN 'task_update' THEN 55 WHEN 'task_done' THEN 55 WHEN 'activity' THEN ${explicitActivitySearch ? 15 : -1000} ELSE 0 END DESC`;
        // Expression (OR) pools keep FTS-rank order: their rare disjuncts
        // float on bm25, and bonus-ordering would bury a rare-delegate match
        // under common-chat rows before JS narrowing ever sees it.
        const eventPoolOrder = textExpression ? `${searchTable}.rank` : `${eventBonusOrder}, ${searchTable}.rank`;
        const eventPreWhere = [...eClauses, ...(eCandidateBounded ? eRowidClauses : [])].join(' AND ');
        // Drive the filtered text read from FTS, then look up each event by id.
        // A reorder onto the type index probes FTS once per event of that type;
        // the filters, candidate order and limit must still apply before ranking.
        const perTypeBranchSql = `
          SELECT e.id, e.type, e.timestamp, e.from_id as "from", e.text, e.metadata, e.agent_id, e.task_id,
                 (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = e.id) as "to_json",
                 ${snippetCol}, 0 as fts_rank
          FROM events e INDEXED BY idx_events_type
          WHERE e.type = ?${nonTypeWhere}
          ORDER BY e.timestamp ${eventHistoryOrder} LIMIT ?`;
        const eventSql = perTypeHistory
          ? (historyTypeList.length === 1
            ? perTypeBranchSql
            : `SELECT * FROM (${historyTypeList.map(() => `SELECT * FROM (${perTypeBranchSql})`).join(' UNION ALL ')}) ORDER BY timestamp ${eventHistoryOrder} LIMIT ?`)
          : effectiveHistoryMode ? `
        SELECT e.id, e.type, e.timestamp, e.from_id as "from", e.text, e.metadata, e.agent_id, e.task_id,
               (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = e.id) as "to_json",
               ${snippetCol}, 0 as fts_rank
        FROM events e ${eventHistoryIndex}
        ${eventWhere}
        ORDER BY e.timestamp ${eventHistoryOrder}${taskId ? `, e.id ${eventHistoryOrder}` : ''} LIMIT ?
      ` : hasEventPreFilter ? `
        SELECT e.id, e.type, e.timestamp, e.from_id as "from", e.text, e.metadata, e.agent_id, e.task_id,
               (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = e.id) as "to_json",
               ${snippetCol}, f.fts_rank
        FROM (
          SELECT e.id, ${searchTable}.rank AS fts_rank
          FROM ${searchTable}
          CROSS JOIN events e ON e.id = ${searchTable}.rowid
          WHERE ${eventPreWhere} AND ${searchTable} MATCH ?
          ORDER BY ${eventPoolOrder}
          LIMIT ?
        ) f
        CROSS JOIN events e ON e.id = f.id
      ` : `
        SELECT e.id, e.type, e.timestamp, e.from_id as "from", e.text, e.metadata, e.agent_id, e.task_id,
               (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = e.id) as "to_json",
               ${snippetCol}, f.fts_rank
        FROM (
          SELECT rowid, rank AS fts_rank
          FROM ${searchTable}
          WHERE ${searchTable} MATCH ?
          ORDER BY rank
          LIMIT ?
        ) f
        JOIN events e ON e.id = f.rowid
        ${eventWhere}
        LIMIT ?
      `;
        const eventParams = perTypeHistory
          ? (historyTypeList.length === 1
            ? [historyTypeList[0], ...nonTypeParams, historyLimit]
            : [...historyTypeList.flatMap(t => [t, ...nonTypeParams, historyLimit]), historyLimit])
          : effectiveHistoryMode
            ? eParams
            : hasEventPreFilter
              ? [...eParams.slice(0, -1), ...(eCandidateBounded ? eRowidParams : []), ftsQuery, candidateLimit]
              : [ftsQuery, candidateLimit, ...eParams];
        eventRows = this.db.prepare(eventSql).all(...eventParams).map(r => ({
          source: 'fleet',
          id: r.id,
          type: r.type,
          timestamp: r.timestamp,
          from: r.from,
          recipients: FleetStore.hydrateEvent(r).recipients,
          text: r.text,
          agentId: r.agent_id,
          task_id: r.task_id ?? null,
          metadata: r.metadata ? JSON.parse(r.metadata) : null,
          snippet: r.snippet?.replace(/<<(.*?)>>/g, '⟨⟨$1⟩⟩'),
          ftsRank: r.fts_rank ?? 0,
        })).filter(row => (effectiveHistoryMode || eventRowMatches(row)) && textMatchesSearchExpression(row, textExpression));
        if (effectiveHistoryMode && _rawStats) _rawStats.rawCount = eventRows.length;
        if (!effectiveHistoryMode && phraseTopUpQuery && poolExactCount(eventRows) < limit) {
          const have = new Set(eventRows.map(r => r.id));
          const ids = phraseTopUpIds(searchTable, eRowidClauses, eRowidParams).filter(id => !have.has(id));
          if (ids.length) {
            // The branch prefilters apply here too: a phrase match outside the
            // window or the agent set is not a candidate. eParams' trailing
            // entry is the pool LIMIT, not a filter param.
            const inIds = paddedInIds(ids);
            const clauses = [...eClauses, `${searchTable}.rowid IN (${inIds.map(() => '?').join(',')})`, `${searchTable} MATCH ?`];
            const topUp = this.db.prepare(`
              SELECT DISTINCT e.id, e.type, e.timestamp, e.from_id as "from", e.text, e.metadata, e.agent_id, e.task_id,
                     (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = e.id) as "to_json",
                     NULL as snippet, ${searchTable}.rank as fts_rank
              FROM ${searchTable}
              JOIN events e ON e.id = ${searchTable}.rowid
              WHERE ${clauses.join(' AND ')}
            `).all(...eParams.slice(0, -1), ...inIds, phraseTopUpQuery).map(r => ({
              source: 'fleet',
              id: r.id,
              type: r.type,
              timestamp: r.timestamp,
              from: r.from,
              recipients: FleetStore.hydrateEvent(r).recipients,
              text: r.text,
              agentId: r.agent_id,
              task_id: r.task_id ?? null,
              metadata: r.metadata ? JSON.parse(r.metadata) : null,
              snippet: null,
              ftsRank: r.fts_rank ?? 0,
            })).filter(row => eventRowMatches(row) && textMatchesSearchExpression(row, textExpression));
            eventRows.push(...topUp);
          }
        }
      }
    }

    if (eventOnly) {
      return effectiveHistoryMode
        ? dedupeByTask(eventRows.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))).slice(0, limit)
        : attachSnippets(dedupeByTask(rankUnifiedSearchRows(eventRows, { terms, query, explicitActivitySearch })).slice(0, limit));
    }

    // 2. Session JSONL entries
    let sessionRows = [];
    if (includeSessions) {
      const sClauses = [];
      const sParams = [];
      if (hasAgent) {
        const owned = agentSpanPredicate(searchSpans, 's.agent_id', 's.timestamp') || { sql: '0', params: [] };
        sClauses.push(owned.sql);
        sParams.push(...owned.params);
      }
      if (sessionRole) { sClauses.push('s.role = ?'); sParams.push(sessionRole); }
      if (since) { sClauses.push('s.timestamp >= ?'); sParams.push(since); }
      if (before) { sClauses.push('s.timestamp < ?'); sParams.push(before); }
      // A session row has no sender and no recipient set, so a filter naming
      // either is false against it — which is not the same as dropping session
      // rows, since `!from:X` is true of them. The compiler answers that; what
      // matters here is that it answers before the LIMIT. Session rows the
      // filter was going to discard used to eat the page: `me <> chief-night`
      // at limit 20 returned one of the two messages in the conversation.
      if (sFilter && sFilter.sql !== '1') { sClauses.push(`(${sFilter.sql})`); sParams.push(...sFilter.params); }
      sParams.push(effectiveHistoryMode ? limit : candidateLimit);
      const sessionWhere = sClauses.length ? `WHERE ${sClauses.join(' AND ')}` : '';
      // Same deferral as the events branch: no snippet per candidate.
      const sSnippetCol = effectiveHistoryMode ? 'substr(s.text, 1, 120) as snippet' : 'NULL as snippet';
      // The same rowid bound as the events branch above, for the same reason.
      // Gated on the index existing, because without it the floor lookup is
      // itself the scan this is removing.
      const sRowidClauses = [];
      const sRowidParams = [];
      if (this._hasIndex('idx_session_entries_ts') && (since || before)) {
        const sWindowTsWhere = since && before
          ? 'timestamp >= ? AND timestamp < ?'
          : since
            ? 'timestamp >= ?'
            : 'timestamp < ?';
        const sWindowTsParams = since && before ? [since, before] : since ? [since] : [before];
        if (since) {
          sRowidClauses.push(`session_entries_fts.rowid >= (SELECT min(id) FROM session_entries INDEXED BY idx_session_entries_ts WHERE ${sWindowTsWhere})`);
          sRowidParams.push(...sWindowTsParams);
        }
        if (before) {
          sRowidClauses.push(`session_entries_fts.rowid <= (SELECT max(id) FROM session_entries INDEXED BY idx_session_entries_ts WHERE ${sWindowTsWhere})`);
          sRowidParams.push(...sWindowTsParams);
        }
      }
      const hasSessionPreFilter = !effectiveHistoryMode && sClauses.length > 0;
      const sCandidateBounded = !!sRowidClauses.length && hasSessionPreFilter
        && !matchListIsShort('session_entries_fts', 'session_entries', 'idx_session_entries_ts');
      const sessionPreWhere = [...sClauses, ...(sCandidateBounded ? sRowidClauses : [])].join(' AND ');
      const sessionSql = effectiveHistoryMode ? `
        SELECT s.id, s.agent_id, s.session_id, s.role, s.timestamp, s.text,
               ${sSnippetCol}, 0 as fts_rank
        FROM session_entries s
        ${sessionWhere}
        ORDER BY s.timestamp DESC LIMIT ?
      ` : hasSessionPreFilter ? `
        SELECT s.id, s.agent_id, s.session_id, s.role, s.timestamp, s.text,
               ${sSnippetCol}, f.fts_rank
        FROM (
          SELECT s.id, session_entries_fts.rank AS fts_rank
          FROM session_entries_fts
          JOIN session_entries s ON s.id = session_entries_fts.rowid
          WHERE ${sessionPreWhere} AND session_entries_fts MATCH ?
          ORDER BY session_entries_fts.rank
          LIMIT ?
        ) f
        CROSS JOIN session_entries s ON s.id = f.id
      ` : `
        SELECT s.id, s.agent_id, s.session_id, s.role, s.timestamp, s.text,
               ${sSnippetCol}, f.fts_rank
        FROM (
          SELECT rowid, rank AS fts_rank
          FROM session_entries_fts
          WHERE session_entries_fts MATCH ?
          ORDER BY rank
          LIMIT ?
        ) f
        JOIN session_entries s ON s.id = f.rowid
        ${sessionWhere}
        LIMIT ?
      `;
      const sessionParams = effectiveHistoryMode
        ? sParams
        : hasSessionPreFilter
          ? [...sParams.slice(0, -1), ...(sCandidateBounded ? sRowidParams : []), ftsQuery, candidateLimit]
          : [ftsQuery, candidateLimit, ...sParams];
      sessionRows = this.db.prepare(sessionSql).all(...sessionParams).map(r => ({
        source: 'session',
        id: r.id,
        agentId: r.agent_id,
        sessionId: r.session_id,
        role: r.role,
        timestamp: r.timestamp,
        text: r.text,
        snippet: r.snippet?.replace(/<<(.*?)>>/g, '⟨⟨$1⟩⟩'),
        ftsRank: r.fts_rank ?? 0,
      })).filter(row => (effectiveHistoryMode || sessionRowMatches(row)) && textMatchesSearchExpression(row, textExpression));
      if (!effectiveHistoryMode && phraseTopUpQuery && poolExactCount(sessionRows) < limit) {
        const have = new Set(sessionRows.map(r => r.id));
        const ids = phraseTopUpIds('session_entries_fts', sRowidClauses, sRowidParams).filter(id => !have.has(id));
        if (ids.length) {
          const inIds = paddedInIds(ids);
          const clauses = [...sClauses, `session_entries_fts.rowid IN (${inIds.map(() => '?').join(',')})`, 'session_entries_fts MATCH ?'];
          const topUp = this.db.prepare(`
            SELECT DISTINCT s.id, s.agent_id, s.session_id, s.role, s.timestamp, s.text,
                   NULL as snippet, session_entries_fts.rank as fts_rank
            FROM session_entries_fts
            JOIN session_entries s ON s.id = session_entries_fts.rowid
            WHERE ${clauses.join(' AND ')}
          `).all(...sParams.slice(0, -1), ...inIds, phraseTopUpQuery).map(r => ({
            source: 'session',
            id: r.id,
            agentId: r.agent_id,
            sessionId: r.session_id,
            role: r.role,
            timestamp: r.timestamp,
            text: r.text,
            snippet: null,
            ftsRank: r.fts_rank ?? 0,
          })).filter(row => sessionRowMatches(row) && textMatchesSearchExpression(row, textExpression));
          sessionRows.push(...topUp);
        }
      }
    }

    if (effectiveHistoryMode) {
      return dedupeByTask([...eventRows, ...sessionRows]
        .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? '')))
        .slice(0, limit);
    }

    return attachSnippets(dedupeByTask(rankUnifiedSearchRows([...eventRows, ...sessionRows], { terms, query, explicitActivitySearch })).slice(0, limit));
  }

  getSearchStats() {
    const eventTypes = this.db.prepare(`
      SELECT type, COUNT(*) AS count
      FROM events
      GROUP BY type
      ORDER BY count DESC, type ASC
    `).all();
    const totalEvents = eventTypes.reduce((sum, row) => sum + row.count, 0);
    const sessionEntries = this.db.prepare('SELECT COUNT(*) AS count FROM session_entries').get()?.count || 0;
    const sessionRoles = this.db.prepare(`
      SELECT role, COUNT(*) AS count
      FROM session_entries
      GROUP BY role
      ORDER BY count DESC, role ASC
    `).all();
    const ftsContentVersion = this.db.prepare("SELECT value FROM search_index_meta WHERE key = 'events_fts_content_version'").get()?.value || null;
    return {
      events: { total: totalEvents, byType: eventTypes },
      sessionEntries: { total: sessionEntries, byRole: sessionRoles },
      fts: { eventsContentVersion: ftsContentVersion },
    };
  }

  // Get N chat events before/after a timestamp (for search context).
  getChatContext(timestamp, window = 3) {
    const cap = Math.min(window, 20);
    const beforeRows = this.db.prepare(`
      SELECT ${this._EVT} FROM events
      WHERE timestamp < ? AND type IN ('chat','delegate','task_done')
      ORDER BY timestamp DESC LIMIT ?
    `).all(timestamp, cap).reverse();
    const afterRows = this.db.prepare(`
      SELECT ${this._EVT} FROM events
      WHERE timestamp > ? AND type IN ('chat','delegate','task_done')
      ORDER BY timestamp ASC LIMIT ?
    `).all(timestamp, cap);
    return { before: beforeRows, after: afterRows };
  }

  // ---- Listener management (for SSE) ----

  onEvent(fn) {
    this._listeners.push(fn);
    return () => {
      this._listeners = this._listeners.filter(f => f !== fn);
    };
  }

  // ---- Migration: import from state.json ----

  importFromStateJson(state) {
    const txn = this.db.transaction(() => {
      // Import agents
      for (const a of (state.agents || [])) {
        this.upsertAgent(a);
      }

      // Import tasks
      for (const t of (state.tasks || [])) {
        this.upsertTask(t);
      }

      // Import messages as events
      for (const m of (state.messages || [])) {
        const type = m._evType || 'chat';
        const meta = {};
        if (m._evType === 'delegate') {
          meta.fromLabel = m._fromLabel;
          meta.toLabel = m._toLabel;
          meta.criteria = m._criteria;
          if (m._message) meta.message = m._message;
        }
        if (m.attachments) meta.attachments = m.attachments;
        if (m._timer) meta.timer = true;
        if (m._raw) meta.raw = true;

        const ts = m.timestamp || new Date().toISOString();
        const result = this._insertEvent.run(
          type,
          ts,
          m.from || null,
          m.text || null,
          Object.keys(meta).length > 0 ? JSON.stringify(meta) : null,
          m._taskId || null,
          m._agent || null
        );

        // Recipient rows carry the read state the import declares. An imported
        // event's recipients are its own; nothing here regroups history.
        const imported = [...new Set((Array.isArray(m.to) ? m.to : [m.to]).filter(Boolean))];
        for (const id of imported) {
          this._insertRecipient.run(result.lastInsertRowid, id, ts, m.read ? 1 : 0);
        }
      }
    });
    txn();
  }

  // ---- Identity transfer ----

  /**
   * Transfer active tasks from one agent to another (for compaction/respawn identity changes).
   * Returns the number of tasks transferred.
   */
  transferTasks(fromAgentId, toAgentId) {
    const at = new Date().toISOString();
    const inserted = [];
    // Which rows are about to move, read BEFORE the UPDATE: afterwards they are
    // indistinguishable from tasks the successor already owned, so the old owner
    // is unrecoverable. This was a raw UPDATE with no event and no task delta, so
    // a compaction or respawn silently moved a task's owner and the log could not
    // say it had ever belonged to anyone else.
    const moving = this.db.prepare("SELECT id FROM tasks WHERE agent = ? AND status != 'done'")
      .all(fromAgentId).map(row => row.id);
    const changes = this.db.transaction(() => {
      const result = this.db.prepare("UPDATE tasks SET agent = ? WHERE agent = ? AND status != 'done'")
        .run(toAgentId, fromAgentId).changes;
      for (const taskId of moving) {
        const task = this.getTask(taskId);
        inserted.push(this._insertTaskStateEvent({
          taskId,
          agentId: toAgentId,
          actorId: null,
          status: task?.status || 'pending',
          reason: `owner transferred from ${fromAgentId} to ${toAgentId}`,
          detail: { transferred: true, previous_agent: fromAgentId, new_agent: toAgentId, transferred_at: at },
          timestamp: at,
        }));
      }
      return result;
    })();
    for (const event of inserted) this._notifyEvent(event);
    return changes;
  }

  /**
   * Transfer unread messages from one agent to another.
   * Returns the number of unread entries transferred.
   */
  transferUnread(fromAgentId, toAgentId) {
    return this.db.prepare("UPDATE OR IGNORE recipients SET agent_id = ? WHERE agent_id = ? AND read = 0")
      .run(toAgentId, fromAgentId).changes;
  }

  /**
   * Find active tasks assigned to any of the given agent IDs.
   */
  getTasksByAgents(agentIds) {
    if (!agentIds.length) return [];
    const placeholders = agentIds.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM tasks WHERE agent IN (${placeholders}) AND status != 'done' ORDER BY delegated_at DESC`)
      .all(...agentIds).map(r => this._hydrateTask(r));
  }

  // ---- Cleanup ----

  addSkillRead(agentId, skillKey) {
    this.db.prepare('INSERT OR IGNORE INTO skill_reads (agent_id, skill_key) VALUES (?, ?)').run(agentId, skillKey);
  }

  clearSkillReads(agentId) {
    this.db.prepare('DELETE FROM skill_reads WHERE agent_id = ?').run(agentId);
  }

  getSkillReads(agentId) {
    return new Set(
      this.db.prepare('SELECT skill_key FROM skill_reads WHERE agent_id = ?').all(agentId).map(r => r.skill_key)
    );
  }

  getAllSkillReadsByAgent() {
    const reads = new Map();
    const rows = this.db.prepare('SELECT agent_id, skill_key FROM skill_reads ORDER BY agent_id').all();
    for (const row of rows) {
      if (!reads.has(row.agent_id)) reads.set(row.agent_id, new Set());
      reads.get(row.agent_id).add(row.skill_key);
    }
    return reads;
  }

  // Store (or replace) a drill report card for an agent.
  addDrillCard(agentId, drillId, { gradient = null, pass = null, card = {} } = {}) {
    this.db.prepare(
      `INSERT INTO drill_cards (agent_id, drill_id, gradient, pass, card_json, graded_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(agent_id, drill_id) DO UPDATE SET
         gradient = excluded.gradient, pass = excluded.pass,
         card_json = excluded.card_json, graded_at = excluded.graded_at`
    ).run(agentId, drillId, gradient, pass == null ? null : (pass ? 1 : 0), JSON.stringify(card));
  }

  // All drill cards for an agent, newest first.
  getDrillCards(agentId) {
    return this.db.prepare(
      'SELECT drill_id, gradient, pass, card_json, graded_at FROM drill_cards WHERE agent_id = ? ORDER BY graded_at DESC'
    ).all(agentId).map(r => ({
      drill: r.drill_id, gradient: r.gradient,
      pass: r.pass == null ? null : !!r.pass,
      gradedAt: r.graded_at,
      card: (() => { try { return JSON.parse(r.card_json); } catch { return {}; } })(),
    }));
  }

  close() {
    this._closed = true;
    this.db.close();
  }
}
