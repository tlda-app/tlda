/**
 * TLDraw sync room management using @tldraw/sync.
 *
 * Replaces the hand-rolled Yjs shape sync with TLDraw's native CRDT protocol.
 * Shapes get proper per-property conflict resolution; signals stay in Yjs.
 */

import { TLSocketRoom, InMemorySyncStorage } from '@tldraw/sync-core'
import { createTLSchema, defaultShapeSchemas, defaultBindingSchemas } from '@tldraw/tlschema'
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { readFile, writeFile, rename, mkdir, appendFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { customShapeSchemas, isLockedSourceCard, isLockedSourceCardOverwrite, lockedSourceCardDiagnostic } from '../../shared/document-shape-schemas.mjs'
import { SIGNAL_REPLAY_WINDOWS } from '../../shared/signals.ts'
import { coalesceInflight } from '../../shared/inflight-coalesce.mjs'


const schema = createTLSchema({
  bindings: defaultBindingSchemas,
  shapes: {
    ...defaultShapeSchemas,
    ...customShapeSchemas,
  },
})

// Exported for the schema regression test: validation is the behavior under
// test, and nothing else reaches it except through a live socket.
export { schema as syncSchema }

// Wrap every record type's validate() to log the actual error before TLDraw
// swallows it into a generic INVALID_RECORD session rejection.
for (const [typeName, recordType] of Object.entries(schema.types)) {
  if (typeof recordType.validate === 'function') {
    const originalValidate = recordType.validate.bind(recordType)
    recordType.validate = function loggingValidate(record) {
      try {
        return originalValidate(record)
      } catch (e) {
        console.error(`[sync] SCHEMA VALIDATION FAILED for type "${typeName}":`, e.message)
        console.error(`[sync] Record ID: ${record?.id}, typeName: ${record?.typeName}`)
        if (record?.props) {
          console.error(`[sync] Record props:`, JSON.stringify(record.props, null, 2))
        }
        throw e
      }
    }
  }
}

// --- Room management ---

/** @type {Map<string, TLSocketRoom>} */
const rooms = new Map()
const roomLoads = new Map()
const roomWrites = new Map()
const deletingRooms = new Set()
const deletedRooms = new Set()

/** Creating a project explicitly permits its room to open again. */
export function allowCreatedProjectRoom(docName) {
  deletedRooms.delete(docName)
}

function trackRoomWrite(docName, promise) {
  if (!roomWrites.has(docName)) roomWrites.set(docName, new Set())
  const writes = roomWrites.get(docName)
  writes.add(promise)
  promise.catch(() => {}).finally(() => {
    writes.delete(promise)
    if (!writes.size && roomWrites.get(docName) === writes) roomWrites.delete(docName)
  })
  return promise
}

/** Close this room and finish its outstanding writes before removing its files. */
export async function withRoomDisposed(docName, removeFiles) {
  if (deletingRooms.has(docName)) throw new Error(`Room ${docName} is being deleted`)
  deletingRooms.add(docName)
  try {
    await roomLoads.get(docName)?.catch(() => {})
    const room = rooms.get(docName)
    room?.close()
    rooms.delete(docName)
    for (const timers of [saveTimers, changeTimers]) {
      clearTimeout(timers.get(docName))
      timers.delete(docName)
    }
    for (const map of [prevSnapshots, prevSnapshotClocks, roomEmptySince, changeListeners, signalCache, signalListeners]) map.delete(docName)
    const projectName = docName.startsWith('doc-') ? docName.slice(4) : docName
    for (const key of shapeAtCache.keys()) if (key.startsWith(`${projectName}:`)) shapeAtCache.delete(key)
    await Promise.allSettled([...(roomWrites.get(docName) || [])])
    const result = await removeFiles()
    deletedRooms.add(docName)
    return result
  } finally {
    deletingRooms.delete(docName)
  }
}

/** Returns all currently active room docNames. */
export function listActiveRooms() {
  return [...rooms.keys()]
}

/**
 * How many documents this process is holding in memory, and how many of those
 * are currently idle candidates for eviction.
 *
 * This exists because on 2026-08-17 nobody could answer "how many rooms are
 * resident" about a server whose memory was dominated by rooms. `listActiveRooms`
 * was already here and nothing surfaced it, so the question got answered from a
 * two-minute log window instead — which reports "no rooms created" for a process
 * holding hundreds, and produced a confidently wrong measurement.
 *
 * @returns {{ resident: number, idle: number }}
 */
export function roomResidency() {
  return { resident: rooms.size, idle: roomEmptySince.size }
}

// --- Idle room eviction ---
//
// `rooms` used to be unbounded for the life of the process: an entry was only
// removed by replaceRoomSnapshot or closeAllRooms, so RSS tracked every document
// ever *opened* rather than the ones in use. On 2026-08-17 that server sat at a
// ~1.9GB floor on a 3.9GB machine with no swap, 97% of it anonymous — with 5,914
// projects on the box, the floor was set by history and only a restart lowered it.
// Each resident document costs twice: the Yjs room, plus `prevSnapshots`, which
// holds a full copy of every record in the document as the changelog diff baseline.
//
// Evicting is safe because both halves are rebuildable, which is checked rather
// than assumed:
//   - the on-disk copy is current — onDataChange schedules a save on a 2s debounce,
//     and we flush any pending one below before closing;
//   - reopening re-establishes the diff baseline, because getOrCreateRoom calls
//     setChangelogBaseline from the loaded snapshot.
//
// It must take the room WITH the snapshot. Dropping `prevSnapshots` alone would be
// the cheap half and it silently costs history: getOrCreateRoom would hand back the
// live room without re-baselining, so the next edit re-baselines instead of diffing
// and never reaches the changelog.
const roomEmptySince = new Map()
const ROOM_IDLE_EVICT_MS = parseInt(process.env.SYNC_ROOM_IDLE_EVICT_MS, 10) || 15 * 60 * 1000
const ROOM_EVICT_SWEEP_MS = parseInt(process.env.SYNC_ROOM_EVICT_SWEEP_MS, 10) || 60 * 1000
let roomEvictTimer = null

/**
 * Evict rooms that have had no sessions for longer than the idle threshold.
 * Exported so it can be driven directly instead of waited on.
 * @param {{ now?: number, idleMs?: number }} [opts]
 * @returns {Promise<string[]>} docNames evicted
 */
export async function evictIdleRooms({ now = Date.now(), idleMs = ROOM_IDLE_EVICT_MS } = {}) {
  const evicted = []
  for (const [docName, emptyAt] of [...roomEmptySince]) {
    if (now - emptyAt < idleMs) continue
    const room = rooms.get(docName)
    if (!room) { roomEmptySince.delete(docName); continue }
    // Someone reconnected without going through getOrCreateRoom. The room is in
    // use; leave it and let the next onSessionRemoved re-mark it.
    if (room.getSessions?.().length) { roomEmptySince.delete(docName); continue }
    try {
      // Take over any debounced save rather than racing it, so the close below
      // cannot land between a change and its write.
      const pending = saveTimers.get(docName)
      if (pending) { clearTimeout(pending); saveTimers.delete(docName) }
      await saveSnapshot(docName, room)
      room.close()
      rooms.delete(docName)
      prevSnapshots.delete(docName)
      prevSnapshotClocks.delete(docName)
      roomEmptySince.delete(docName)
      evicted.push(docName)
      console.log(`[sync] Room evicted (idle): ${docName}`)
    } catch (e) {
      // Keep the room rather than drop it half-closed; try again next sweep.
      console.error(`[sync] Failed to evict ${docName}:`, e.message)
    }
  }
  return evicted
}

/** Start the periodic idle-room sweep. Idempotent. */
export function startRoomEvictionSweep() {
  if (roomEvictTimer) return
  roomEvictTimer = setInterval(() => {
    evictIdleRooms().catch(e => console.error('[sync] Room eviction sweep failed:', e.message))
  }, ROOM_EVICT_SWEEP_MS)
  roomEvictTimer.unref?.()
}

/** Stop the periodic sweep. */
export function stopRoomEvictionSweep() {
  if (!roomEvictTimer) return
  clearInterval(roomEvictTimer)
  roomEvictTimer = null
}

/** @type {string} */
let projectsDir = ''

/** @type {((failure: object) => void | Promise<void>) | null} */
let signalFailureReporter = null

/** @type {((docName: string, changes: object[]) => void) | null} */
let shapeChangeReporter = null


/** @type {Map<string, Set<(event: object) => void>>} */
const changeListeners = new Map()

/**
 * Initialize the sync rooms module with the projects directory.
 * @param {string} dir - Path to server/projects/ directory
 * @param {{ onSignalFailure?: (failure: object) => void | Promise<void>, onShapeChanged?: (docName: string, changes: object[]) => void }} options
 */
export function initSyncRooms(dir, options = {}) {
  projectsDir = dir
  signalFailureReporter = typeof options.onSignalFailure === 'function' ? options.onSignalFailure : null
  shapeChangeReporter = typeof options.onShapeChanged === 'function' ? options.onShapeChanged : null
  // Unref'd, so a test that forgets to stop it still exits.
  if (options.evictIdleRooms !== false) startRoomEvictionSweep()
}

/**
 * Get snapshot file path for a document.
 * Room names use "doc-{project}" convention; strip prefix for storage path.
 */
function projectFilePath(docName, filename) {
  if (!projectsDir) throw new Error(`sync-rooms used before initSyncRooms(dir); refusing to resolve ${filename} against the working directory`)
  const projectName = docName.startsWith('doc-') ? docName.slice(4) : docName
  return join(projectsDir, projectName, filename)
}

function snapshotPath(docName) {
  return projectFilePath(docName, 'sync-snapshot.json')
}

/**
 * Load a room snapshot from disk if it exists.
 */
async function loadSnapshot(docName) {
  const path = snapshotPath(docName)
  try {
    const data = await readFile(path, 'utf-8')
    return JSON.parse(data)
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error(`[sync] Failed to load snapshot for ${docName}:`, e.message)
    }
    return null
  }
}

/**
 * Save a room snapshot to disk (atomic write, async to avoid blocking event loop).
 */
function saveSnapshot(docName, room) {
  if (room.isClosed() || deletingRooms.has(docName)) return Promise.resolve()
  return trackRoomWrite(docName, (async () => {
  const path = snapshotPath(docName)
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })

  const snapshot = room.getCurrentSnapshot()
  const tmp = path + '.tmp'
  await writeFile(tmp, JSON.stringify(snapshot))
  await rename(tmp, path)
  })())
}

/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const saveTimers = new Map()

/**
 * Schedule a debounced snapshot save.
 */
function scheduleSave(docName, room) {
  if (room.isClosed() || deletingRooms.has(docName)) return
  if (saveTimers.has(docName)) clearTimeout(saveTimers.get(docName))
  saveTimers.set(docName, setTimeout(() => {
    saveTimers.delete(docName)
    saveSnapshot(docName, room)
      .catch(e => console.error(`[sync] Failed to save snapshot for ${docName}:`, e.message))
  }, 2000))
}

/**
 * Notify change listeners for a document.
 * @param {string} docName
 * @param {object[]} [changes] - Optional array of change entries from recordChanges
 */
function notifyChangeListeners(docName, changes) {
  const listeners = changeListeners.get(docName)
  if (!listeners) return
  const event = { docName, timestamp: Date.now() }
  if (changes && changes.length > 0) event.changes = changes
  for (const cb of listeners) {
    try { cb(event) } catch {}
  }
  // The owning application supplies any notification transport.
  if (changes && changes.length > 0) {
    shapeChangeReporter?.(docName, changes)
  }
}

// --- Change log: append-only JSONL of shape mutations ---

/** @type {Map<string, Map<string, { state: object, clock: number }>>} */
const prevSnapshots = new Map()

/** @type {Map<string, number>} */
const prevSnapshotClocks = new Map()

/** @type {Map<string, ReturnType<typeof setTimeout>>} */
const changeTimers = new Map()

/**
 * Get changelog file path for a document.
 */
function changelogPath(docName) {
  return projectFilePath(docName, 'changelog.jsonl.gz')
}

/**
 * Build a lookup map from a snapshot's documents array.
 * @param {{ state: object, lastChangedClock: number }[]} docs
 * @returns {Map<string, { state: object, clock: number }>}
 */
function buildDocMap(docs) {
  const m = new Map()
  for (const d of docs) {
    if (d.state?.id) m.set(d.state.id, { state: d.state, clock: d.lastChangedClock })
  }
  return m
}

/**
 * Record a whole-snapshot baseline for future delta diffs.
 * @param {string} docName
 * @param {{ documents: { state: object, lastChangedClock: number }[], documentClock?: number }} snapshot
 */
function setChangelogBaseline(docName, snapshot) {
  prevSnapshots.set(docName, buildDocMap(snapshot.documents))
  prevSnapshotClocks.set(docName, snapshot.documentClock ?? 0)
}

/**
 * Read the sync storage's changed-record diff since our previous changelog clock.
 * @param {string} docName
 * @param {TLSocketRoom} room
 * @returns {{ diff: { puts: Record<string, object | [object, object]>, deletes: string[] }, documentClock: number, wipeAll?: boolean } | null}
 */
function getStorageChangesSinceBaseline(docName, room) {
  const sinceClock = prevSnapshotClocks.get(docName)
  if (sinceClock == null || !room.storage?.transaction) return null

  const result = room.storage.transaction((txn) => txn.getChangesSince(sinceClock))
  return result.result ? { ...result.result, documentClock: result.documentClock } : null
}

/**
 * Full-snapshot diff fallback used for first baseline and unusual storage reset cases.
 * @param {string} docName
 * @param {TLSocketRoom} room
 * @returns {object[]|null}
 */
function recordChangesFromSnapshot(docName, room) {
  const snapshot = room.getCurrentSnapshot()
  const current = buildDocMap(snapshot.documents)
  const prev = prevSnapshots.get(docName)

  if (!prev) {
    setChangelogBaseline(docName, snapshot)
    return null
  }

  const entries = []
  const ts = Date.now()

  for (const [id, { state, clock }] of current) {
    const old = prev.get(id)
    if (!old) {
      entries.push({ ts, action: 'create', id, type: state.typeName, shapeType: state.type, state })
    } else if (old.clock !== clock) {
      const diff = shallowDiff(old.state, state)
      if (diff) {
        entries.push({ ts, action: 'update', id, type: state.typeName, shapeType: state.type, diff })
      }
    }
  }

  for (const [id, { state }] of prev) {
    if (!current.has(id)) {
      entries.push({ ts, action: 'delete', id, type: state.typeName, shapeType: state.type })
    }
  }

  prevSnapshots.set(docName, current)
  prevSnapshotClocks.set(docName, snapshot.documentClock ?? 0)

  return writeInterestingChanges(docName, entries)
}

/**
 * Append interesting entries to the changelog and return the notification payload.
 * @param {string} docName
 * @param {object[]} entries
 * @returns {object[]|null}
 */
function writeInterestingChanges(docName, entries) {
  if (entries.length === 0) return null

  // Filter to interesting records (shapes, not camera/pointer/instance state)
  const interesting = entries.filter(e =>
    e.type === 'shape' || e.action === 'delete'
  )
  if (interesting.length === 0) return null

  const path = changelogPath(docName)
  const lines = interesting.map(e => JSON.stringify(e)).join('\n') + '\n'
  const compressed = gzipSync(lines)
  trackRoomWrite(docName, appendFile(path, compressed)).catch(e => console.error(`[changelog] Failed to write ${path}:`, e.message))

  return interesting
}

/**
 * Diff changed records against previous, append changes to JSONL log.
 * Returns the interesting changes (shape creates/updates/deletes) for real-time notification.
 * @returns {object[]|null}
 */
function recordChanges(docName, room) {
  const prev = prevSnapshots.get(docName)

  // First call for this room: just record baseline, no diff
  if (!prev) {
    return recordChangesFromSnapshot(docName, room)
  }

  const changes = getStorageChangesSinceBaseline(docName, room)
  if (!changes) return null

  // If storage can no longer tell us every deletion since the previous clock,
  // fall back to the old whole-doc diff once to restore a correct baseline.
  if (changes.wipeAll) return recordChangesFromSnapshot(docName, room)

  const entries = []
  const ts = Date.now()
  const currentClock = changes.documentClock

  for (const [id, value] of Object.entries(changes.diff.puts ?? {})) {
    const state = Array.isArray(value) ? value[1] : value
    const old = prev.get(id)
    if (!old) {
      entries.push({ ts, action: 'create', id, type: state.typeName, shapeType: state.type, state })
    } else {
      const diff = shallowDiff(old.state, state)
      if (diff) {
        entries.push({ ts, action: 'update', id, type: state.typeName, shapeType: state.type, diff })
      }
    }
    prev.set(id, { state, clock: currentClock })
  }

  for (const id of changes.diff.deletes ?? []) {
    const old = prev.get(id)
    if (old) {
      const { state } = old
      entries.push({ ts, action: 'delete', id, type: state.typeName, shapeType: state.type })
      prev.delete(id)
    }
  }

  prevSnapshotClocks.set(docName, currentClock)

  return writeInterestingChanges(docName, entries)
}

function flushChangeLog(docName, room) {
  changeTimers.delete(docName)
  const changes = recordChanges(docName, room)
  notifyChangeListeners(docName, changes)
}

function scheduleChangeFlush(docName, room) {
  if (room.isClosed() || deletingRooms.has(docName)) return
  if (changeTimers.has(docName)) clearTimeout(changeTimers.get(docName))
  changeTimers.set(docName, setTimeout(() => flushChangeLog(docName, room), 50))
}

/**
 * Shallow diff two record states. Returns changed fields or null if identical.
 */
function shallowDiff(a, b) {
  const diff = {}
  let changed = false
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const av = a[key], bv = b[key]
    if (av === bv) continue
    // Deep compare for objects (props, meta)
    if (typeof av === 'object' && typeof bv === 'object' && av !== null && bv !== null) {
      if (JSON.stringify(av) === JSON.stringify(bv)) continue
    }
    diff[key] = { from: av, to: bv }
    changed = true
  }
  return changed ? diff : null
}

/**
 * Get or create a TLSocketRoom for a document.
 * @param {string} docName
 * @returns {Promise<TLSocketRoom>}
 */
// ─── Room-load throttle ────────────────────────────────────────────────────
// A server restart triggers a reconnection storm: every client/tab/daemon
// reconnects at once, and each reconnect loads its room's snapshot — an async
// readFile, then a SYNCHRONOUS JSON.parse + `new TLSocketRoom(initialSnapshot)`
// (CPU-heavy Yjs apply). Loading all of them concurrently pegs the single-
// threaded event loop, so /health and new requests can't get a turn for ~30s.
// Cap how many load at once and yield the loop between them, so the server
// stays responsive while rooms load in the background. Already-loaded rooms
// return immediately above and never touch this throttle (no steady-state cost).
const ROOM_LOAD_CONCURRENCY = 3
let _roomLoadsInFlight = 0
const _roomLoadWaiters = []
function _acquireRoomLoadSlot() {
  if (_roomLoadsInFlight < ROOM_LOAD_CONCURRENCY) {
    _roomLoadsInFlight++
    return Promise.resolve()
  }
  return new Promise(resolve => _roomLoadWaiters.push(resolve))
}
function _releaseRoomLoadSlot() {
  const next = _roomLoadWaiters.shift()
  if (next) next()           // hand the slot to the next waiter (count unchanged)
  else _roomLoadsInFlight--
}

export async function getOrCreateRoom(docName) {
  if (deletingRooms.has(docName)) throw new Error(`Room ${docName} is being deleted`)
  if (deletedRooms.has(docName)) throw Object.assign(new Error(`Room "${docName}" was deleted`), { status: 404 })
  if (rooms.has(docName)) {
    // Touched, so restart its idle clock. Deliberately a refresh rather than a
    // delete: most access is server-side and opens no session, so clearing the
    // mark here would leave exactly those rooms resident forever — the gap this
    // eviction exists to close. Idle means "no sessions and untouched", and the
    // sweep still refuses to evict anything holding a live session.
    roomEmptySince.set(docName, Date.now())
    return rooms.get(docName)
  }

  return coalesceInflight(roomLoads, docName, async () => {
  await _acquireRoomLoadSlot()
  try {
    if (deletingRooms.has(docName)) throw new Error(`Room ${docName} is being deleted`)
    // Re-check: another caller may have created it while we waited for a slot.
    if (rooms.has(docName)) return rooms.get(docName)

    const snapshot = await loadSnapshot(docName)
    if (deletingRooms.has(docName)) throw new Error(`Room ${docName} is being deleted`)
    // Re-check after await — another concurrent caller may have already created it
    if (rooms.has(docName)) return rooms.get(docName)

    const opts = {
      schema,
      log: {
        warn: (...args) => console.warn(`[sync:${docName}]`, ...args),
        error: (...args) => console.error(`[sync:${docName}]`, ...args),
      },
      onSessionRemoved: (_room, { sessionId, numSessionsRemaining }) => {
        console.log(`[sync] Session removed from "${docName}": ${sessionId} (${numSessionsRemaining} remaining)`)
        if (numSessionsRemaining === 0) roomEmptySince.set(docName, Date.now())
        else roomEmptySince.delete(docName)
      },
      onDataChange: () => {
        scheduleSave(docName, room)
        scheduleChangeFlush(docName, room)
      },
      onAfterReceiveMessage: ({ message }) => {
        if (message?.type === 'push') scheduleSave(docName, room)
      },
    }

    let room
    if (snapshot) {
      opts.initialSnapshot = snapshot
      room = new TLSocketRoom(opts)
      setChangelogBaseline(docName, snapshot)
      console.log(`[sync] Room created: ${docName} (loaded snapshot)`)
    } else {
      room = new TLSocketRoom(opts)
      console.log(`[sync] Room created: ${docName}`)
    }

    rooms.set(docName, room)
    // Marked idle from birth. Plenty of rooms are created by server-side reads
    // that never open a session, so waiting for onSessionRemoved would leave
    // exactly those resident forever. If a session does connect, the sweep sees
    // it and un-marks; when the last one leaves, onSessionRemoved re-marks.
    roomEmptySince.set(docName, Date.now())
    // Yield so /health and other requests can run before the next queued load.
    await new Promise(r => setImmediate(r))
    return room
  } finally {
    _releaseRoomLoadSlot()
  }
  })
}

/**
 * Subscribe to shape changes for a document. Returns unsubscribe function.
 * @param {string} docName
 * @param {(event: object) => void} callback
 * @returns {() => void}
 */
export function onShapeChange(docName, callback) {
  if (!changeListeners.has(docName)) changeListeners.set(docName, new Set())
  changeListeners.get(docName).add(callback)
  return () => changeListeners.get(docName)?.delete(callback)
}

/**
 * Get all records from a room (for REST API).
 * @param {string} docName
 * @param {string} [typeFilter] - Optional shape type filter (e.g., 'math-note')
 * @returns {object[]}
 */
export async function getRoomRecords(docName, typeFilter) {
  const room = await getOrCreateRoom(docName)

  const snapshot = room.getCurrentSnapshot()
  let records = snapshot.documents.map(d => d.state)

  if (typeFilter) {
    const types = new Set(typeFilter.split(','))
    records = records.filter(r => r.typeName === 'shape' && types.has(r.type))
  }

  return records
}

/**
 * Atomically update a shape in a room (for REST API).
 * @param {string} docName
 * @param {object} shape - Full shape record to put
 */
export async function putShape(docName, shape) {
  assertTypedRoomRecord(shape, docName)
  const room = await getOrCreateRoom(docName)
  room.storage.transaction((txn) => {
    refuseLockedSourceCardOverwrite(txn.get(shape.id), shape, 'overwrite')
    txn.set(shape.id, shape)
  })
}

/**
 * A reader's locked source card (an inline-doc with props.locked) is an edge
 * only the reader may retarget, unlock or delete, through the canvas, which
 * writes over the sync socket. Every server-side writer below checks the lock
 * inside its own transaction, so no REST or MCP caller can get past it by
 * upserting, retyping or deleting the record.
 */
export class LockedSourceCardError extends Error {
  constructor(shape, action) {
    super(lockedSourceCardDiagnostic(shape, action))
    this.name = 'LockedSourceCardError'
    this.status = 409
  }
}

function refuseLockedSourceCardOverwrite(current, next, action) {
  if (isLockedSourceCardOverwrite(current, next)) throw new LockedSourceCardError(current, action)
}

/**
 * Server-side writers go straight to room storage, past the schema a client's
 * store applies. A record with no typeName stored there can never load: every
 * client refuses the whole room with "Missing definition for record type
 * undefined". So every server write refuses such a record here.
 */
export class UntypedRoomRecordError extends Error {
  constructor(record, where) {
    const id = record && typeof record === 'object' ? record.id : undefined
    const typed = record && typeof record === 'object' && typeof record.typeName === 'string' && record.typeName
    const subject = typeof id === 'string' && id ? id : 'a record with no id'
    super(`refusing to write ${subject} to ${where}: ${typed ? 'it has no id' : 'it has no typeName'}` +
      (!typed && record && typeof record === 'object' && record.type ? ` (type "${record.type}"; a shape needs typeName "shape")` : ''))
    this.name = 'UntypedRoomRecordError'
  }
}

export function assertTypedRoomRecord(record, where) {
  if (!record || typeof record !== 'object' || typeof record.id !== 'string' || !record.id ||
      typeof record.typeName !== 'string' || !record.typeName) {
    throw new UntypedRoomRecordError(record, where)
  }
}

/**
 * Atomically update specific fields of a shape (read-modify-write).
 * @param {string} docName
 * @param {string} shapeId
 * @param {(shape: object) => object} updater - Takes current shape, returns updated shape
 */
export async function updateShape(docName, shapeId, updater) {
  const room = await getOrCreateRoom(docName)
  room.storage.transaction((txn) => {
    const current = txn.get(shapeId)
    if (!current) throw new Error(`Shape not found: ${shapeId}`)
    const updated = updater(current)
    assertTypedRoomRecord(updated, docName)
    refuseLockedSourceCardOverwrite(current, updated, 'retarget')
    txn.set(shapeId, updated)
  })
}

/** Atomically create or update a shape in a room. */
export async function upsertShape(docName, shapeId, updater) {
  const room = await getOrCreateRoom(docName)
  room.storage.transaction((txn) => {
    const current = txn.get(shapeId) || null
    const next = updater(current)
    assertTypedRoomRecord(next, docName)
    refuseLockedSourceCardOverwrite(current, next, 'overwrite')
    txn.set(shapeId, next)
  })
}

/**
 * Get a single record from a room by ID.
 * @param {string} docName
 * @param {string} recordId
 * @returns {object|null}
 */
export async function getRecord(docName, recordId) {
  const room = await getOrCreateRoom(docName)
  return room.getRecord(recordId) ?? null
}

// --- Signal cache + listeners ---

/** @type {Map<string, Map<string, object>>} docName → (signalKey → {key, ...data, timestamp}) */
const signalCache = new Map()

/** @type {Map<string, Set<(signal: object) => void>>} */
const signalListeners = new Map()

function describeSignalError(err) {
  return err?.stack || err?.message || String(err)
}

function reportSignalFailure(failure) {
  const enriched = {
    timestamp: Date.now(),
    ...failure,
    error: describeSignalError(failure.error),
  }
  if (!signalFailureReporter) {
    console.warn('[sync-signal] failure:', JSON.stringify(enriched))
    return
  }
  Promise.resolve(signalFailureReporter(enriched)).catch((err) => {
    console.error('[sync-signal] failure reporter failed:', describeSignalError(err))
  })
}

/**
 * Broadcast a custom message to all connected sessions in a room.
 * Also caches the signal for replay to reconnecting clients.
 * @param {string} docName
 * @param {string} key - Signal key (e.g., 'signal:reload')
 * @param {object} data - Signal payload
 */
export function broadcastSignal(docName, key, data) {
  const message = { key, ...data, timestamp: data.timestamp || Date.now() }

  // Cache for replay on reconnect
  if (!signalCache.has(docName)) signalCache.set(docName, new Map())
  signalCache.get(docName).set(key, message)

  // Notify signal listeners (SSE streams, MCP observers)
  const listeners = signalListeners.get(docName)
  if (listeners) {
    for (const cb of listeners) {
      try {
        cb(message)
      } catch (err) {
        reportSignalFailure({
          operation: 'listener',
          docName,
          key,
          error: err,
        })
      }
    }
  }

  const room = rooms.get(docName)
  if (!room) return
  for (const session of room.getSessions()) {
    if (session.isConnected) {
      try {
        room.sendCustomMessage(session.sessionId, message)
      } catch (err) {
        reportSignalFailure({
          operation: 'broadcast-send',
          docName,
          key,
          sessionId: session.sessionId,
          error: err,
        })
      }
    }
  }
}

/**
 * Read the last cached value of a signal (for REST/MCP access).
 * @param {string} docName
 * @param {string} key
 * @returns {object|null}
 */
export function getLastSignal(docName, key) {
  return signalCache.get(docName)?.get(key) ?? null
}

/**
 * Subscribe to signal broadcasts for a document. Returns unsubscribe function.
 * @param {string} docName
 * @param {(signal: object) => void} callback - Called with {key, ...data, timestamp}
 * @returns {() => void}
 */
export function onSignal(docName, callback) {
  if (!signalListeners.has(docName)) signalListeners.set(docName, new Set())
  signalListeners.get(docName).add(callback)
  return () => signalListeners.get(docName)?.delete(callback)
}

/**
 * Send cached signals to a newly connected session.
 * Call right after handleSocketConnect.
 * @param {string} docName
 * @param {string} sessionId
 */
export function replayCachedSignals(docName, sessionId) {
  const cache = signalCache.get(docName)
  if (!cache) return
  const room = rooms.get(docName)
  if (!room) return

  const now = Date.now()
  for (const [key, maxAge] of Object.entries(SIGNAL_REPLAY_WINDOWS)) {
    const cached = cache.get(key)
    if (cached && (now - (cached.timestamp || 0)) < maxAge) {
      try {
        room.sendCustomMessage(sessionId, cached)
      } catch (err) {
        reportSignalFailure({
          operation: 'replay-send',
          docName,
          key,
          sessionId,
          error: err,
        })
      }
    }
  }
}

// ─── Global events (cross-document) ─────────────────────────────

/** @type {Set<(event: object) => void>} */
const globalEventListeners = new Set()

/**
 * Emit a global event to all SSE subscribers (cross-document).
 *
 * A listener may be async. One that is gets its rejection routed to the same
 * place a synchronous throw goes, because `try { cb(event) } catch` does NOT
 * catch a rejected promise — the call returns cleanly and the rejection
 * surfaces later as an unhandled rejection with no idea which listener
 * produced it. That mattered here before anything was async: the QA-watch
 * listener in unified-server.mjs calls the fleet store, and the store is moving
 * behind an async proxy.
 *
 * Emitting stays fire-and-forget by contract — this is a broadcast, no caller
 * awaits it, and one slow listener must not hold up the rest. So a listener's
 * failure is reported, not propagated.
 *
 * The failure is REPORTED, which is the other half of this. The previous
 * version discarded the error entirely, so every listener failure — including
 * the store being unreachable — became silence.
 *
 * @param {string} type - Event type (e.g., 'doc-arrived')
 * @param {object} data - Event payload
 */
export function emitGlobalEvent(type, data) {
  const event = { type, ...data, timestamp: Date.now() }
  for (const cb of globalEventListeners) {
    try {
      const result = cb(event)
      if (result && typeof result.then === 'function') {
        result.then(undefined, e => {
          // Reported, not rethrown: listeners are independent subscribers and
          // the emitter has no way to recover on one's behalf. Propagating
          // would let a single bad listener break every other one.
          console.error(`[global-event] async listener failed for ${type}:`, e?.message || e)
        })
      }
    } catch (e) {
      // Reported, not rethrown: same reason as the async branch above — one
      // listener's failure must not stop the broadcast reaching the others.
      console.error(`[global-event] listener threw for ${type}:`, e?.message || e)
    }
  }
}

/**
 * Subscribe to global events. Returns unsubscribe function.
 * @param {(event: object) => void} callback
 * @returns {() => void}
 */
export function onGlobalEvent(callback) {
  globalEventListeners.add(callback)
  return () => globalEventListeners.delete(callback)
}

/**
 * Delete a shape from a room.
 * @param {string} docName
 * @param {string} shapeId
 */
export async function deleteShape(docName, shapeId) {
  const room = await getOrCreateRoom(docName)
  room.storage.transaction((txn) => {
    const current = txn.get(shapeId)
    if (isLockedSourceCard(current)) throw new LockedSourceCardError(current, 'delete')
    txn.delete(shapeId)
  })
}

/**
 * Flush all pending saves (for graceful shutdown).
 */
export function flushAllRooms() {
  for (const [docName, timer] of changeTimers) {
    clearTimeout(timer)
    const room = rooms.get(docName)
    if (room) {
      try {
        flushChangeLog(docName, room)
      } catch (e) {
        console.error(`[sync] Failed to flush changelog for ${docName}:`, e.message)
      }
    } else {
      changeTimers.delete(docName)
    }
  }

  for (const [docName, timer] of saveTimers) {
    clearTimeout(timer)
    saveTimers.delete(docName)
    const room = rooms.get(docName)
    if (room) {
      try {
        // Use synchronous writes at shutdown so process.exit() doesn't interrupt them.
        const path = snapshotPath(docName)
        const dir = dirname(path)
        mkdirSync(dir, { recursive: true })
        const snapshot = room.getCurrentSnapshot()
        const tmp = path + '.tmp'
        writeFileSync(tmp, JSON.stringify(snapshot))
        renameSync(tmp, path)
        console.log(`[sync] Flushed snapshot: ${docName}`)
      } catch (e) {
        console.error(`[sync] Failed to flush ${docName}:`, e.message)
      }
    }
  }
}

/**
 * Replace a room's snapshot. Closes the existing room, writes the new snapshot
 * to disk, and lets it reload on next access. Connected clients will reconnect.
 */
export function replaceRoomSnapshot(docName, snapshot) {
  for (const doc of snapshot?.documents || []) assertTypedRoomRecord(doc?.state, docName)
  const existing = rooms.get(docName)
  if (existing) {
    existing.close()
    rooms.delete(docName)
    roomEmptySince.delete(docName)
    console.log(`[sync] Room closed for snapshot replace: ${docName}`)
  }
  const changeTimer = changeTimers.get(docName)
  if (changeTimer) {
    clearTimeout(changeTimer)
    changeTimers.delete(docName)
  }
  const path = snapshotPath(docName)
  const dir = dirname(path)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const tmp = path + '.tmp'
  writeFileSync(tmp, JSON.stringify(snapshot))
  renameSync(tmp, path)
  setChangelogBaseline(docName, snapshot)
  console.log(`[sync] Snapshot replaced: ${docName}`)
}

// --- Shape history replay ---

/** @type {Map<string, { shapes: object[], ts: number }>} LRU cache for shape-at queries */
const shapeAtCache = new Map()
const SHAPE_AT_CACHE_MAX = 50

/**
 * Reconstruct the set of shapes that existed at a given timestamp.
 * Streams the shape changelog JSONL line-by-line to avoid blocking the event
 * loop on large files (survival-draft's log is 75 MB+).
 *
 * Pre-changelog shapes (in current snapshot but never mentioned in changelog)
 * are included — they existed before the changelog started.
 *
 * @param {string} projectName
 * @param {number} timestamp - Unix ms timestamp
 * @returns {Promise<{ shapes: object[], changelogRange: { first: number, last: number } | null }>}
 */
export async function getShapesAt(projectName, timestamp) {
  const cacheKey = `${projectName}:${timestamp}`
  if (shapeAtCache.has(cacheKey)) {
    // Move to end (most recently used)
    const cached = shapeAtCache.get(cacheKey)
    shapeAtCache.delete(cacheKey)
    shapeAtCache.set(cacheKey, cached)
    return cached
  }

  const docName = `doc-${projectName}`
  const logPath = changelogPath(docName)

  // Read changelog async (libuv thread pool — event loop stays free during read),
  // then parse in batches to avoid a 1-2s synchronous parse block.
  let entries = []
  try {
    const raw = await readFile(logPath)
    const content = gunzipSync(raw).toString('utf-8')
    const lines = content.split('\n')
    const BATCH = 500
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (!line) continue
      try {
        const entry = JSON.parse(line)
        if (entry) entries.push(entry)
      } catch {}
      // Yield to event loop every BATCH lines; 500 lines ≈ 15ms at typical parse rates
      if (i > 0 && i % BATCH === 0) await new Promise(r => setImmediate(r))
    }
  } catch (e) {
    if (e.code !== 'ENOENT') {
      console.error(`[sync] Failed to read changelog for ${projectName}:`, e.message)
    }
  }

  entries.sort((a, b) => a.ts - b.ts)

  const changelogRange = entries.length > 0
    ? { first: entries[0].ts, last: entries[entries.length - 1].ts }
    : null

  // Replay: apply all ops up to timestamp
  const shapes = new Map() // id → state

  for (const entry of entries) {
    if (entry.ts > timestamp) break

    switch (entry.action) {
      case 'create':
        if (entry.state) shapes.set(entry.id, { ...entry.state })
        break
      case 'update': {
        const existing = shapes.get(entry.id)
        if (existing && entry.diff) {
          for (const [key, change] of Object.entries(entry.diff)) {
            if (typeof change === 'object' && change !== null && 'to' in change) {
              existing[key] = change.to
            }
          }
        }
        break
      }
      case 'delete':
        shapes.delete(entry.id)
        break
    }
  }

  // Include pre-changelog shapes: shapes in the current snapshot that
  // never appeared in the changelog at all (existed before logging started)
  const mentionedIds = new Set(entries.map(e => e.id))
  const snapPath = snapshotPath(docName)
  try {
    const snapData = await readFile(snapPath, 'utf-8')
    const snapshot = JSON.parse(snapData)
    for (const doc of (snapshot.documents || [])) {
      const state = doc.state
      if (!state?.id) continue
      if (state.typeName !== 'shape') continue
      if (mentionedIds.has(state.id)) continue
      shapes.set(state.id, state)
    }
  } catch {}

  // Filter to shape data only (type, props, meta, position)
  const result = {
    shapes: [...shapes.values()].map(s => {
      if (s.type === 'svg-page' || s.type === 'html-page') {
        return { id: s.id, type: s.type, typeName: s.typeName, x: s.x, y: s.y, props: s.props, meta: s.meta }
      }
      return s
    }),
    changelogRange,
  }

  // Cache with LRU eviction
  shapeAtCache.set(cacheKey, result)
  if (shapeAtCache.size > SHAPE_AT_CACHE_MAX) {
    const oldest = shapeAtCache.keys().next().value
    shapeAtCache.delete(oldest)
  }

  return result
}

/**
 * Close all rooms (for graceful shutdown).
 */
export function closeAllRooms() {
  stopRoomEvictionSweep()
  flushAllRooms()
  for (const [docName, room] of rooms) {
    room.close()
    console.log(`[sync] Room closed: ${docName}`)
  }
  rooms.clear()
  roomEmptySince.clear()
}
