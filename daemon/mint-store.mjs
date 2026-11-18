import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'

export class MintFactConflictError extends Error {
  constructor(mintId, fact, current, incoming) {
    super(`mint ${mintId} already has a different ${fact}`)
    this.name = 'MintFactConflictError'
    this.code = 'mint-fact-conflict'
    this.fact = fact
    this.current = current
    this.incoming = incoming
  }
}
const COLUMNS = new Set([
  'fleet_id',
  'friendly_name',
  'env_name',
  'metadata',
  'launch_recipe',
  'process_state',
  'session_id',
  'session_path',
])

function encoded(value) {
  return value == null ? null : (typeof value === 'string' ? value : JSON.stringify(value))
}

function decoded(value) {
  if (value == null) return null
  try { return JSON.parse(value) } catch { return value }
}

function mintRow(row) {
  return row ? {
    mintId: row.mint_id,
    fleetId: row.fleet_id,
    friendlyName: row.friendly_name,
    envName: row.env_name,
    metadata: decoded(row.metadata),
    launchRecipe: decoded(row.launch_recipe),
    processState: decoded(row.process_state),
    sessionId: row.session_id,
    sessionPath: row.session_path,
    provisionalSessionId: row.provisional_session_id ?? null,
    joinedAt: row.joined_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } : null
}

export function readMintFacts(file, mintId) {
  if (!file || !mintId || !fs.existsSync(file)) return null
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'daemon_mints'").get()
    if (!table) return null
    return mintRow(db.prepare('SELECT * FROM daemon_mints WHERE mint_id = ?').get(mintId))
  } finally {
    db.close()
  }
}

export function resolveLoginFleetId({ explicitFleetId = null, mintId = null, storeFile = null } = {}) {
  return explicitFleetId || readMintFacts(storeFile, mintId)?.fleetId || null
}

export function resolveMintFacts(file, identifier, { envName = null } = {}) {
  if (!file || !identifier || !fs.existsSync(file)) return null
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'daemon_mints'").get()) return null
    return mintRow(
      db.prepare('SELECT * FROM daemon_mints WHERE mint_id = ?').get(identifier)
      || db.prepare('SELECT * FROM daemon_mints WHERE fleet_id = ?').get(identifier)
      || (envName ? db.prepare('SELECT * FROM daemon_mints WHERE friendly_name = ? AND env_name = ? ORDER BY created_at DESC LIMIT 1').get(identifier, envName) : null)
    )
  } finally {
    db.close()
  }
}

export class MintStore {
  constructor(file, { defaultEnvName = null } = {}) {
    this.defaultEnvName = defaultEnvName
    fs.mkdirSync(path.dirname(file), { recursive: true })
    this.db = new Database(file)
    this.db.pragma('busy_timeout = 5000')
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS daemon_mints (
        mint_id TEXT PRIMARY KEY,
        fleet_id TEXT UNIQUE,
        friendly_name TEXT,
        env_name TEXT,
        metadata TEXT,
        launch_recipe TEXT,
        process_state TEXT,
        session_id TEXT,
        session_path TEXT,
        provisional_session_id TEXT,
        joined_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `)
    const cols = this.db.prepare('PRAGMA table_info(daemon_mints)').all().map(col => col.name)
    if (!cols.includes('env_name')) this.db.exec('ALTER TABLE daemon_mints ADD COLUMN env_name TEXT')
    // The pre-minted session id a launch emits before any worker exists. It
    // used to land in `session_id`, which made the join gate read an emission
    // as an observation: every fresh claude mint joined at mint, and the
    // never-joined sweep structurally could not see the class. `session_id`
    // now means observed only; the provisional value lives here, where no
    // observed-reader looks, until an observation promotes past it.
    if (!cols.includes('provisional_session_id')) this.db.exec('ALTER TABLE daemon_mints ADD COLUMN provisional_session_id TEXT')
    // Recover the environment of every mint that recorded it in `metadata` and
    // not in the column. `getByFriendlyName` filters on the column, so those
    // rows were unfindable by name — `tlda agent wake <name>` answered "no local
    // mint recorded" for beings that were joined, had a fleet id, and were
    // sitting in this table. They are agents, so leaving them stranded to avoid
    // a backfill is not a trade worth making; the fact is already in the row and
    // this only moves it where the lookup reads.
    this.db.exec(`
      UPDATE daemon_mints
      SET env_name = json_extract(metadata, '$.envName')
      WHERE env_name IS NULL
        AND metadata IS NOT NULL
        AND json_valid(metadata)
        AND json_extract(metadata, '$.envName') IS NOT NULL
    `)
  }

  ensure(mintId, now = new Date().toISOString()) {
    if (!mintId) throw new Error('mint_id is required')
    this.db.prepare(`
      INSERT INTO daemon_mints (mint_id, created_at, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(mint_id) DO NOTHING
    `).run(mintId, now, now)
    return this.get(mintId)
  }

  get(mintId) {
    const row = this.db.prepare('SELECT * FROM daemon_mints WHERE mint_id = ?').get(mintId)
    return mintRow(row)
  }

  list() {
    return this.db.prepare('SELECT * FROM daemon_mints').all().map(mintRow)
  }

  updateWorkingDirectories(mintId, { launchCwd, processCwd }) {
    return this.db.transaction(() => {
      const facts = this.get(mintId)
      if (!facts) throw new Error(`no daemon mint facts for ${mintId}`)
      if (launchCwd !== undefined && facts.launchRecipe) this.updateLaunchRecipe(mintId, { ...facts.launchRecipe, cwd: launchCwd })
      if (processCwd !== undefined && facts.processState) this.updateProcessState(mintId, { ...facts.processState, cwd: processCwd })
      return this.get(mintId)
    })()
  }

  getByFleetId(fleetId) {
    const row = this.db.prepare('SELECT * FROM daemon_mints WHERE fleet_id = ?').get(fleetId)
    return mintRow(row)
  }

  // Identity-only callers must not load and decode the launch payload.
  getMintIdByFleetId(fleetId) {
    return this.db.prepare('SELECT mint_id FROM daemon_mints WHERE fleet_id = ?').get(fleetId)?.mint_id ?? null
  }

  getByFriendlyName(name, envName = this.defaultEnvName) {
    if (!envName) throw new Error('mint friendly-name lookup requires env_name')
    const row = this.db.prepare(`
      SELECT * FROM daemon_mints WHERE friendly_name = ? AND env_name = ?
      ORDER BY created_at DESC LIMIT 1
    `).get(name, envName)
    return mintRow(row)
  }

  getAllByFriendlyName(name) {
    return this.db.prepare(`
      SELECT * FROM daemon_mints WHERE friendly_name = ?
      ORDER BY created_at DESC
    `).all(name).map(mintRow)
  }

  resolve(identifier, { envName = this.defaultEnvName } = {}) {
    if (!identifier) return null
    return this.get(identifier)
      || this.getByFleetId(identifier)
      || (envName ? this.getByFriendlyName(identifier, envName) : null)
  }

  // The allocator's answer is the authority on a mint's name. A mint that asks for
  // a taken name is assigned an alternate rather than rejected — that is the
  // design, not a failure — so the requested name written before the seat answered
  // is superseded here. setFact would call the two a conflict and leave the mint
  // unable to record the identity it was actually given.
  updateFriendlyName(mintId, friendlyName, now = new Date().toISOString()) {
    if (!mintId || !friendlyName) throw new Error('mint_id and friendly_name are required')
    const result = this.db.prepare(`
      UPDATE daemon_mints
      SET friendly_name = ?, updated_at = ?
      WHERE mint_id = ?
    `).run(friendlyName, now, mintId)
    if (result.changes !== 1) throw new Error(`no daemon mint facts for ${mintId}`)
    return this.get(mintId)
  }

  updateProcessState(mintId, processState, now = new Date().toISOString()) {
    const incoming = encoded(processState)
    if (!mintId || incoming == null) throw new Error('mint_id and process_state are required')
    const result = this.db.prepare(`
      UPDATE daemon_mints
      SET process_state = ?, updated_at = ?
      WHERE mint_id = ?
    `).run(incoming, now, mintId)
    if (result.changes !== 1) throw new Error(`no daemon mint facts for ${mintId}`)
    return this.get(mintId)
  }

  // F2 record-at-creation: write the final {tmux_session, daemon_key} into
  // the mint row before the process spawns. Merge-preserving — first write
  // sets the fact, a retry under a new session replaces it, an identical
  // retry leaves it — so the later full process_state write composes (it
  // replaces via updateProcessState) and a failed bind can never leave a
  // live session on a bare row. Throws on failure: pre-spawn there is no
  // session yet, so the launch fails clean.
  recordPreSpawnSession(mintId, tmuxSession, daemonKey = null, now = new Date().toISOString()) {
    if (!mintId) throw new Error('mint_id is required')
    if (!tmuxSession) throw new Error('tmux_session is required')
    const existing = this.get(mintId)?.processState
    const names = { tmux_session: tmuxSession, ...(daemonKey ? { daemon_key: daemonKey } : {}) }
    if (existing == null) {
      return this.setFact(mintId, 'process_state', names, now)
    }
    if (typeof existing !== 'object' || existing.tmux_session !== tmuxSession) {
      return this.updateProcessState(mintId, { ...(typeof existing === 'object' ? existing : {}), ...names }, now)
    }
    return this.get(mintId)
  }

  // A restart is a new process under the same identity, so its session is new.
  // `setFact` would call the previous session a conflict, which is what it is for
  // an identity fact and wrong for a per-launch one. Same reasoning as
  // updateProcessState directly above, which exists because the process changes
  // for exactly the same reason.
  updateSessionFacts(mintId, { sessionId = null, sessionPath = null } = {}, now = new Date().toISOString()) {
    if (!mintId) throw new Error('mint_id is required')
    if (sessionId == null && sessionPath == null) return this.get(mintId)
    const sets = []
    const values = []
    if (sessionId != null) {
      sets.push('session_id = ?')
      values.push(sessionId)
      // Promotion is one-way: an observed identity supersedes the emission,
      // so the provisional column clears rather than lingering as a second
      // answer. Every candidate-reader takes observed first anyway; this
      // keeps "provisional" meaning "not yet observed" instead of "also".
      sets.push('provisional_session_id = NULL')
    }
    if (sessionPath != null) { sets.push('session_path = ?'); values.push(sessionPath) }
    const result = this.db.prepare(`
      UPDATE daemon_mints
      SET ${sets.join(', ')}, updated_at = ?
      WHERE mint_id = ?
    `).run(...values, now, mintId)
    if (result.changes !== 1) throw new Error(`no daemon mint facts for ${mintId}`)
    return this.get(mintId)
  }

  // Record a launch-emitted session id that no observation has confirmed.
  // Overwrites like the other per-launch facts: a wake that relaunches fresh
  // rotates the provisional identity, and setFact would call that a conflict.
  // Deliberately not in COLUMNS for the same reason — this is never set once.
  updateProvisionalSession(mintId, provisionalSessionId, now = new Date().toISOString()) {
    if (!mintId) throw new Error('mint_id is required')
    if (provisionalSessionId == null) return this.get(mintId)
    const result = this.db.prepare(`
      UPDATE daemon_mints
      SET provisional_session_id = ?, updated_at = ?
      WHERE mint_id = ?
    `).run(provisionalSessionId, now, mintId)
    if (result.changes !== 1) throw new Error(`no daemon mint facts for ${mintId}`)
    return this.get(mintId)
  }

  updateLaunchRecipe(mintId, launchRecipe, now = new Date().toISOString()) {
    const incoming = encoded(launchRecipe)
    if (!mintId || incoming == null) throw new Error('mint_id and launch_recipe are required')
    const result = this.db.prepare(`
      UPDATE daemon_mints
      SET launch_recipe = ?, updated_at = ?
      WHERE mint_id = ?
    `).run(incoming, now, mintId)
    if (result.changes !== 1) throw new Error(`no daemon mint facts for ${mintId}`)
    return this.get(mintId)
  }

  setFact(mintId, fact, value, now = new Date().toISOString()) {
    if (!COLUMNS.has(fact)) throw new Error(`unknown mint fact: ${fact}`)
    const incoming = encoded(value)
    if (incoming == null) return this.ensure(mintId, now)
    const update = this.db.transaction(() => {
      this.ensure(mintId, now)
      const current = this.db.prepare(`SELECT ${fact} AS value FROM daemon_mints WHERE mint_id = ?`).get(mintId)?.value ?? null
      if (current != null && current !== incoming) {
        throw new MintFactConflictError(mintId, fact, decoded(current), value)
      }
      if (current == null) {
        this.db.prepare(`UPDATE daemon_mints SET ${fact} = ?, updated_at = ? WHERE mint_id = ?`).run(incoming, now, mintId)
      }
      return this.get(mintId)
    })
    return update()
  }

  // Retirement is the server's verdict that this identity is not to run any
  // more. It lives in `process_state` beside `alive` because it is a fact about
  // this agent's process, and it has to be settable in both directions --
  // `setFact` is write-once by design and conflicts on a second value, so it is
  // the wrong tool for a flag that `reanimate` clears.
  //
  // Absent rather than false when cleared: a row that was never retired and a
  // row that was retired and revived are the same state, and storing `false`
  // would invite a reader to tell them apart on a difference that carries no
  // meaning.
  setRetired(mintId, retired, now = new Date().toISOString()) {
    const row = this.get(mintId);
    if (!row) return null;
    const processState = { ...(row.processState || {}) };
    if (retired) processState.retired = true;
    else delete processState.retired;
    return this.updateProcessState(mintId, processState, now);
  }

  markJoined(mintId, now = new Date().toISOString()) {
    this.ensure(mintId, now)
    this.db.prepare(`
      UPDATE daemon_mints SET joined_at = COALESCE(joined_at, ?), updated_at = ?
      WHERE mint_id = ?
    `).run(now, now, mintId)
    return this.get(mintId)
  }

  // P1 sweep population: rows that never joined and are older than the
  // launch-latency grace cutoff. Ordered oldest first so the longest-unjoined
  // get their verdict first.
  unjoinedOlderThan(cutoffIso) {
    return this.db.prepare(`
      SELECT mint_id, fleet_id, friendly_name, env_name, metadata, process_state,
             session_id, session_path, provisional_session_id, joined_at, created_at, updated_at
      FROM daemon_mints WHERE joined_at IS NULL AND created_at < ?
      ORDER BY created_at ASC
    `).all(cutoffIso).map(mintRow)
  }

  close() {
    this.db.close()
  }
}
