/**
 * The historical document index's own database file (Search Part 4).
 *
 * The index is derived from the shadow repos, so it lives in its own SQLite
 * file beside fleet.db (`doc-history.db` in the same directory) rather than in
 * fleet.db. Deleting that file and backfilling rebuilds it without touching
 * fleet.db. The tables are `DOC_HISTORY_SCHEMA` in doc-history-index.mjs.
 *
 * A store re-checks the file on every call: when it has been deleted (or
 * replaced) since it was opened, the next call opens the path again, so a feed
 * or backfill after a deletion recreates the file instead of writing into the
 * unlinked one. A search on a missing file answers nothing and creates nothing.
 */
import { existsSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

import Database from 'better-sqlite3'

import {
  DOC_HISTORY_SCHEMA,
  clearDocHistoryProject,
  currentDocumentFiles,
  docBlobsKnown,
  docHistoryState,
  recordDocVersion,
  searchDocHistory,
} from './doc-history-index.mjs'

export const DOC_HISTORY_DB_FILE = 'doc-history.db'

/** The index file for the fleet store at `fleetDbPath`: `doc-history.db` in its directory. */
export function docHistoryDbPath(fleetDbPath) {
  if (!fleetDbPath) throw new Error('docHistoryDbPath needs the fleet store path the index sits beside')
  return join(dirname(fleetDbPath), DOC_HISTORY_DB_FILE)
}

export class DocHistoryStore {
  constructor(dbPath) {
    if (!dbPath) throw new Error('DocHistoryStore needs a database path')
    this.dbPath = dbPath
    this._db = null
    this._ino = null
  }

  // The open connection, (re)opened when the file at the path is not the one
  // it holds. `create: false` answers null for a missing file.
  _open({ create = true } = {}) {
    let stat = null
    try { stat = statSync(this.dbPath) } catch { /* missing */ }
    if (this._db && stat && stat.ino === this._ino) return this._db
    if (this._db) {
      try { this._db.close() } catch { /* already closed */ }
      this._db = null
      this._ino = null
    }
    if (!stat) {
      if (!create) return null
      // A WAL or shared-memory file left behind by a deleted index belongs to
      // the old file; opening a new file beside it would replay its frames.
      for (const suffix of ['-wal', '-shm']) rmSync(`${this.dbPath}${suffix}`, { force: true })
    }
    const db = new Database(this.dbPath)
    db.pragma('journal_mode = WAL')
    db.pragma('busy_timeout = 5000')
    db.exec(DOC_HISTORY_SCHEMA)
    this._db = db
    this._ino = statSync(this.dbPath).ino
    return db
  }

  get db() { return this._open() }

  exists() { return existsSync(this.dbPath) }

  recordDocVersion(payload) { return recordDocVersion(this._open(), payload) }
  docBlobsKnown(blobs) { return docBlobsKnown(this._open(), blobs) }
  docHistoryState(project) { return docHistoryState(this._open(), project) }
  clearDocHistoryProject(project) { return clearDocHistoryProject(this._open(), project) }

  searchDocHistory(query, options = {}) {
    const db = this._open({ create: false })
    if (db) return searchDocHistory(db, query, options)
    const heads = Object.fromEntries((options.headsFor || []).map(name => [String(name), null]))
    return { rows: [], heads, candidates: 0 }
  }

  // Null when there is no index file: no index is not an index with no matches.
  currentDocumentFiles(options = {}) {
    const db = this._open({ create: false })
    return db ? currentDocumentFiles(db, options) : null
  }

  close() {
    if (!this._db) return
    try { this._db.close() } finally {
      this._db = null
      this._ino = null
    }
  }
}
