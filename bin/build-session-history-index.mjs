#!/usr/bin/env node
// One-shot index builder, run OUT OF BAND. Default: idx_session_entries_ts.
// Explicit attended migrations, one flag each:
//   node bin/build-session-history-index.mjs <db> --amend-target
//     idx_events_amend_target, for amendment lookup;
//   node bin/build-session-history-index.mjs <db> --from-type
//     idx_events_from_type_ts, for search reads of one sender's events of one
//     type. A full read and sort of `events`; on a 43.8 GB store, time it on a
//     copy first.
// The server's automatic invocation never supplies either flag. On a populated
// store, schedule it when writes can pause; do not put it on the boot path.
//
// Why this is a separate process and not a line in FleetStore's boot-path index
// block. `session_entries` is 816,736 rows in a 10.6 GB fleet.db, and the global
// history query that scans it was measured on the live box at 21.2 seconds.
// CREATE INDEX has to do that same read plus a sort, so this costs tens of
// seconds on a database of that size. Two places it therefore must not run:
//
//   - the server boot path, which would block the port opening for that long;
//   - the FleetStore worker thread, which holds the only fleet.db connection and
//     serves every store call one at a time. A build there would queue every
//     read and write behind it, which is the same stall this index exists to
//     remove, just relocated.
//
// So: own process, own connection. In WAL a writer blocks no reader, so the
// independent readers can continue. It does hold the write lock: a waiting
// write on the single store worker also delays reads queued behind that write.
// The busy timeout does not make that interval interruption-free.
//
// Crash safety is SQLite's, not ours. CREATE INDEX is a single transaction: a
// restart mid-build rolls it back and leaves no index and no partial state. The
// next boot runs this again, and IF NOT EXISTS makes an already-built index a
// no-op that exits in milliseconds.

import path from 'node:path'
import os from 'node:os'
import Database from 'better-sqlite3'

import { FleetStore } from '../server/lib/fleet-store.mjs'

// `attended` targets are never built by the server's automatic invocation;
// their absence on a populated store is an error the operator asked about.
const TARGETS = {
  '': {
    index: 'idx_session_entries_ts', table: 'session_entries', tag: '[session-history-index]', attended: false,
    sql: 'CREATE INDEX IF NOT EXISTS idx_session_entries_ts ON session_entries(timestamp DESC)',
  },
  '--amend-target': {
    index: 'idx_events_amend_target', table: 'events', tag: '[amend-target-index]', attended: true,
    sql: `CREATE INDEX IF NOT EXISTS idx_events_amend_target ON events(json_extract(metadata, '$.amends'), id DESC)
       WHERE type = 'amend'`,
  },
  '--from-type': {
    index: 'idx_events_from_type_ts', table: 'events', tag: '[from-type-index]', attended: true,
    sql: FleetStore.FROM_TYPE_INDEX_SQL,
  },
}

const args = process.argv.slice(2)
const flags = args.filter(arg => arg.startsWith('--'))
const positional = args.filter(arg => !arg.startsWith('--'))
if (flags.length > 1 || flags.some(flag => !TARGETS[flag]) || positional.length > 1) {
  throw new Error('Usage: build-session-history-index.mjs [database-path] [--amend-target | --from-type]')
}
const target = TARGETS[flags[0] || '']
const INDEX = target.index
const TABLE = target.table
const dbPath = positional[0] || process.env.TLDA_FLEET_DB
  || path.join(os.homedir(), '.config', 'tlda', 'fleet.db')

const log = (...a) => console.log(target.tag, ...a)

// Every exit here sets process.exitCode and returns rather than calling
// process.exit(), so the close below actually runs and checkpoints the WAL.
// process.exit() terminates before `finally`, which would leave the WAL for
// the next opener to recover — survivable, and pointless to choose.
function build(db) {
  const present = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='index' AND name = ?"
  ).get(INDEX)
  if (present) {
    log(`${INDEX} already present; nothing to do`)
    return 0
  }

  const table = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
  ).get(TABLE)
  if (!table) {
    log(`no ${TABLE} table in ${dbPath}; ${INDEX} was not created`)
    return target.attended ? 1 : 0
  }

  log(`building ${INDEX} on ${dbPath}, started ${new Date().toISOString()} — writes and store calls behind them wait`)
  const started = performance.now()
  db.exec(target.sql)
  log(`built in ${((performance.now() - started) / 1000).toFixed(3)}s: ${INDEX}, finished ${new Date().toISOString()}`)
  return 0
}

let db
try {
  db = new Database(dbPath)
} catch (err) {
  log(`could not open ${dbPath}: ${err.message}`)
  process.exitCode = 1
}

if (db) {
  try {
    process.exitCode = build(db)
  } catch (err) {
    // Reported, not rethrown. A failure leaves the database exactly as it was
    // and global session history exactly as slow as it was; the exit code says
    // so. Rethrowing would add an unhandled-rejection stack to the server log
    // for a condition the next boot retries by itself.
    log(`build failed, index not created: ${err.message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}
