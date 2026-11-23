import Database from 'better-sqlite3'

export class EditOperationStore {
  constructor(dbPath, { clock = () => Date.now() } = {}) {
    this.db = new Database(dbPath)
    this.clock = clock
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS edit_operations (
        operation_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, absolute_path TEXT NOT NULL,
        operation_json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', observed_at_ms INTEGER NOT NULL,
        disposition_key TEXT, disposition_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS edit_operations_pending_path
        ON edit_operations(absolute_path, observed_at_ms) WHERE state = 'pending';
    `)
    this.insertOperation = this.db.prepare(`INSERT OR IGNORE INTO edit_operations
      (operation_id,agent_id,absolute_path,operation_json,state,observed_at_ms) VALUES (?,?,?,?, 'pending',?)`)
    this.pendingPath = this.db.prepare(`SELECT * FROM edit_operations WHERE absolute_path=? AND state='pending' AND observed_at_ms>=? ORDER BY observed_at_ms,operation_id`)
    this.settleOperation = this.db.prepare(`UPDATE edit_operations SET state='settled', disposition_key=?, disposition_reason='settled'
      WHERE operation_id=? AND state='pending'`)
  }
  record(agentId, absolutePath, operation) {
    if (!operation?.operation_id) return false
    return this.insertOperation.run(operation.operation_id, agentId, absolutePath, JSON.stringify(operation), this.clock()).changes > 0
  }
  pendingForPaths(paths, { sinceMs = 0 } = {}) {
    const found = new Map()
    for (const path of paths) for (const row of this.pendingPath.all(path, sinceMs)) found.set(row.operation_id, row)
    return [...found.values()].sort((a,b) => a.observed_at_ms-b.observed_at_ms || a.operation_id.localeCompare(b.operation_id)).map(row => ({
      operationId: row.operation_id, path: row.absolute_path,
      agentId: row.agent_id, operation: JSON.parse(row.operation_json), ts: row.observed_at_ms,
    }))
  }
  // A settle that committed an operation's content consumes it: the row leaves
  // `pending`, names the revision that carried it, and never credits another
  // settle. Only a pending row moves, so a second settle cannot re-stamp it.
  settle(operationIds, revision) {
    let changed = 0
    this.db.transaction(() => { for (const id of operationIds) changed += this.settleOperation.run(String(revision), id).changes })()
    return changed
  }
  state(operationId) { return this.db.prepare('SELECT state,disposition_key,disposition_reason FROM edit_operations WHERE operation_id=?').get(operationId) || null }
  close() { this.db.close() }
}
