import { fork } from 'child_process'
import { createHash } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { pendingHarnessWork, readTranscriptWindow } from './harness-background-work.mjs'
import { shellAttributionParts } from './shell-attribution-parts.mjs'

import { ledgerSessionId, tailLedgerSessionInput } from '../agent-runtime/ledger-session-tail.mjs'
import { codexRolloutIsTopLevel } from '../agent-runtime/resolve-transcript.mjs'
import { agentConfigDirForSessionPath, resolveClaudeSessionBase } from '../agent-launch/resume.mjs'
import { claudeAccountConfigRoots } from '../agent-launch/claude-center.mjs'
import { harnessFactsToEnvelope } from '../agent-runtime/codex-activity.mjs'
import {
  ACTIVITY_HEALTH_BOUNDARIES,
  ACTIVITY_HEALTH_OK,
  ACTIVITY_HEALTH_UNAVAILABLE,
  ACTIVITY_HEALTH_UNKNOWN,
} from '../shared/activity-health.mjs'
import { BUFFER_BACKPRESSURE_PAUSE_AT as OUTBOX_BACKPRESSURE_PAUSE_AT, BUFFER_BACKPRESSURE_RESUME_AT as OUTBOX_BACKPRESSURE_RESUME_AT } from './broker-transport.mjs'

const DEFAULT_DISPLAY_REPLAY_MAX_BYTES = 256 * 1024
const CODEX_SEARCH_BACKFILL_VERSION = 'codex-normalized-text-v1'
const CATCHUP_DISPLAY_OUTPUT_TYPES = new Set(['activity', 'context', 'qualification', 'terminalChat', 'nativeTask'])
const JSONL_RUNTIME_FAILURE_BOUNDARIES = {
  'start-failed': ACTIVITY_HEALTH_BOUNDARIES.WATCH_START_FAILED,
  error: ACTIVITY_HEALTH_BOUNDARIES.WATCH_RUNTIME_ERROR,
  'ack-failed': ACTIVITY_HEALTH_BOUNDARIES.WATCH_ACK_FAILED,
  'delivery-failed': ACTIVITY_HEALTH_BOUNDARIES.WATCH_DELIVERY_FAILED,
  'tail-error': ACTIVITY_HEALTH_BOUNDARIES.WATCH_RUNTIME_ERROR,
}
const CLOSED_IPC_ERROR_CODES = new Set(['EPIPE', 'ERR_IPC_CHANNEL_CLOSED'])
const FIRST_JSONL_RECORD_MAX_BYTES = 2 * 1024 * 1024

function isClosedIpcError(e) {
  if (CLOSED_IPC_ERROR_CODES.has(e?.code)) return true
  return /EPIPE|IPC channel closed|channel closed/i.test(String(e?.message || e || ''))
}

async function readFirstJsonlRecord(jsonlPath) {
  let fd
  try {
    fd = await fs.promises.open(jsonlPath, 'r')
    const chunks = []
    let total = 0
    while (total < FIRST_JSONL_RECORD_MAX_BYTES) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, FIRST_JSONL_RECORD_MAX_BYTES - total))
      const { bytesRead: bytes } = await fd.read(chunk, 0, chunk.length, total)
      if (!bytes) break
      const newline = chunk.subarray(0, bytes).indexOf(10)
      if (newline >= 0) {
        chunks.push(chunk.subarray(0, newline))
        break
      }
      chunks.push(chunk.subarray(0, bytes))
      total += bytes
    }
    const line = Buffer.concat(chunks).toString('utf8').trim()
    return line ? JSON.parse(line) : null
  } catch {
    return null
  } finally {
    if (fd != null) await fd.close()
  }
}

function nativeSubagentDescriptorFromRecord(first, jsonlPath) {
  if (first.type === 'session_meta' && (first.payload?.thread_source === 'subagent' || first.payload?.source?.subagent?.thread_spawn)) {
    const payload = first.payload
    const source = payload.source?.subagent?.thread_spawn || {}
    const harnessChildId = payload.id || payload.session_id
    const parentSessionId = payload.parent_thread_id || source.parent_thread_id
    if (!harnessChildId || !parentSessionId) return null
    return {
      harnessKind: 'codex',
      harnessChildId,
      parentSessionId,
      childName: payload.agent_nickname || source.agent_nickname || null,
      ...(payload.agent_path || source.agent_path ? { agentPath: payload.agent_path || source.agent_path } : {}),
      ...(Number.isInteger(payload.subagent_history_start_ordinal) ? { historyStart: payload.subagent_history_start_ordinal } : {}),
      cwd: payload.cwd ?? null,
    }
  }
  if ((first.isSidechain === true || first.type === 'fork-context-ref') && first.agentId) {
    const parentSessionId = first.parentSessionId || first.sessionId || path.basename(path.dirname(path.dirname(jsonlPath)))
    if (!parentSessionId) return null
    return {
      harnessKind: 'claude',
      harnessChildId: first.agentId,
      parentSessionId,
      ...(first.type === 'fork-context-ref' ? { fork: true } : {}),
      childName: null,
      cwd: first.cwd ?? null,
    }
  }
  return null
}

export async function nativeSubagentDescriptor(jsonlPath) {
  const first = await readFirstJsonlRecord(jsonlPath)
  return first ? nativeSubagentDescriptorFromRecord(first, jsonlPath) : null
}

const NATIVE_SUBAGENT_LIVE_WINDOW_MS = 10 * 60 * 1000

export function nativeSubagentOperationId({ daemonKey, parentAgentId, harnessKind, harnessChildId }) {
  const key = [daemonKey, parentAgentId, harnessKind, harnessChildId].join('\0')
  return `subagent-observed:${createHash('sha256').update(key).digest('hex')}`
}

export async function observeNativeSubagent(sendMsgWithReply, daemonKey, parentAgentId, descriptor) {
  const { harnessKind, harnessChildId, childName } = descriptor
  const result = await sendMsgWithReply({
    type: 'subagent-observed',
    operation_id: nativeSubagentOperationId({ daemonKey, parentAgentId, harnessKind, harnessChildId }),
    parent_agent_id: parentAgentId,
    child_name: childName || harnessChildId.slice(0, 8),
  })
  if (!result?.agent?.id) throw new Error('subagent-observed returned no child agent')
  return result.agent.id
}

export function nativeSubagentRoutesFromWatchers(watchers, parentAgentId, childAgentIds = []) {
  const wanted = new Set(childAgentIds)
  const routes = []
  for (const pw of watchers) {
    const native = pw.nativeSubagent
    if (!native?.agentId || native.parentAgentId !== parentAgentId) continue
    if (wanted.size && !wanted.has(native.agentId)) continue
    routes.push({
      child_agent_id: native.agentId,
      native_agent_id: native.harnessChildId,
      harness: native.harnessKind,
    })
  }
  return routes
}

export function nativeSubagentRouteForToolUseFromWatchers(watchers, parentAgentId, toolUseId) {
  if (!toolUseId) return null
  for (const pw of watchers) {
    const native = pw.nativeSubagent
    if (!native?.agentId || native.parentAgentId !== parentAgentId) continue
    if (!jsonlTailContainsToolUseId(pw.jsonlPath, toolUseId)) continue
    return {
      child_agent_id: native.agentId,
      native_agent_id: native.harnessChildId,
      harness: native.harnessKind,
    }
  }
  return null
}

function jsonlTailContainsToolUseId(jsonlPath, toolUseId) {
  if (!jsonlPath || !toolUseId) return false
  let fd
  try {
    fd = fs.openSync(jsonlPath, 'r')
    const size = fs.fstatSync(fd).size
    const length = Math.min(size, 1024 * 1024)
    const buffer = Buffer.alloc(length)
    fs.readSync(fd, buffer, 0, length, size - length)
    return buffer.toString('utf8').includes(JSON.stringify(toolUseId))
  } catch {
    return false
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export function catchupReplayBoundary({ startOffset = 0, liveOffset = 0, thresholdBytes = DEFAULT_DISPLAY_REPLAY_MAX_BYTES } = {}) {
  if (!Number.isFinite(startOffset) || !Number.isFinite(liveOffset)) return null
  if (!Number.isFinite(thresholdBytes) || thresholdBytes < 0) return null
  return liveOffset - startOffset > thresholdBytes ? liveOffset : null
}

export function shouldSuppressCatchupOutput(output) {
  return CATCHUP_DISPLAY_OUTPUT_TYPES.has(output?.type)
}

// Whether a tail mirrors typed text into fleet chat. Capture defaults ON:
// a default restated per harness is how five silent falses happened, so a
// harness opts out with an explicit `terminalChat: false` and a reason, and
// anything else captures. A native subagent has no terminal and no human:
// its `user` records are the parent's Task prompt and the tool results
// feeding it back, and mirroring those produced the parent's brief in
// Skip's chat, signed by Skip — so subagent tails never mirror.
export function terminalChatForTail(harness, nativeSubagent) {
  return harness?.terminalChat !== false && !nativeSubagent
}

export function createCoalescedSyncRunner(run) {
  let running = false
  let pending = null
  let pendingResolvers = []

  async function sync(value) {
    if (running) {
      pending = value
      return new Promise((resolve, reject) => {
        pendingResolvers.push({ resolve, reject })
      })
    }
    running = true
    try {
      await run(value)
    } finally {
      running = false
      if (pending) {
        const next = pending
        const resolvers = pendingResolvers
        pending = null
        pendingResolvers = []
        try {
          await sync(next)
          for (const item of resolvers) item.resolve()
        } catch (e) {
          for (const item of resolvers) item.reject(e)
          throw e
        }
      }
    }
  }

  return { sync }
}

// Historical owner classification answers "which fleet ids appear in this
// file?" It is not a claim that every historical file is the owner's current
// immutable session. Only live/current identity observations may write through
// to the permission ledger.
export function recordSessionOwnersInCache({
  cursors,
  sessionId,
  owners,
  persistIdentity = true,
  recordIdentity = () => {},
  identityInput = owner => ({ fleet_id: owner }),
}) {
  if (!sessionId) return false
  const entry = cursors[sessionId] || (cursors[sessionId] = {})
  const prev = entry.owners || []
  const merged = owners && owners.length ? [...new Set([...prev, ...owners])] : prev
  const changed = !entry.classified || merged.length !== prev.length
  entry.owners = merged
  entry.classified = true
  if (persistIdentity) {
    for (const owner of merged) recordIdentity(identityInput(owner))
  }
  return changed
}

export function jsonlRuntimeFailureActivityHealth(pw, kind, detail = {}) {
  const boundary = JSONL_RUNTIME_FAILURE_BOUNDARIES[kind]
  if (!boundary) throw new Error(`unknown JSONL runtime failure kind: ${kind}`)
  const fallbackReason = detail.error || detail.reason || `${kind} for ${pw?.jsonlPath ? path.basename(pw.jsonlPath) : 'unknown jsonl'}`
  return {
    state: ACTIVITY_HEALTH_UNAVAILABLE,
    boundary,
    reason: detail.error || fallbackReason,
    sessionId: pw?.sessionId || null,
    jsonlPath: pw?.jsonlPath || null,
  }
}

export function jsonlOwnershipState(entry = {}, daemonKey = null) {
  const owner = entry?.owner || {}
  if (owner.state === 'ignore') return 'ignore'
  if (owner.state === 'mine' && (!owner.daemon_key || owner.daemon_key === daemonKey)) return 'mine'
  return 'unknown'
}

export function classifyLoginMarkerOwner(marker = {}, daemonKey = null) {
  if (!marker?.daemon_key) return 'unknown'
  return marker.daemon_key === daemonKey ? 'mine' : 'ignore'
}

export function createJsonlIngesterMessageHandler({
  log,
  childWatchers,
  cursors,
  scheduleCursorSave,
  refreshIngestionCaughtUp,
  handleJsonlBackfillBatch,
  handleJsonlBackfillSessionComplete,
  handleJsonlBackfillJobDone,
  retireJsonlTail,
  processJsonlChildOutputs,
  sendJsonlIngesterMessage,
  maybeCompleteDisplayCatchup,
  updateJsonlCursorFromTail,
  scheduleJsonlTailIdle,
  onWatcherCaughtUp = null,
}) {
  return async function handleJsonlIngesterMessage(msg) {
    if (msg?.type === 'ready') {
      log.info('JSONL ingester child ready')
      return
    }
    if (msg?.type === 'job-batch') {
      void handleJsonlBackfillBatch(msg)
      return
    }
    if (msg?.type === 'job-session-complete') {
      handleJsonlBackfillSessionComplete(msg)
      return
    }
    if (msg?.type === 'job-complete' || msg?.type === 'job-failed') {
      handleJsonlBackfillJobDone(msg)
      return
    }
    const pw = msg?.watchId ? childWatchers.get(msg.watchId) : null
    // Not a fault of the watch: the record was read as bookkeeping.
    if (msg?.type === 'unrecognized-record') {
      log.warn(`Claude transcript record type "${msg.recordType}" is not one agent-runtime/claude-status.mjs knows; read as bookkeeping (${msg.count} so far in ${path.basename(msg.jsonlPath || '')})`)
      return
    }
    if (msg?.type === 'warn') {
      if (pw) pw.statusHealthy = false
      log.warn(`${msg.warning || 'JSONL ingester warning'}${msg.jsonlPath ? ` for ${path.basename(msg.jsonlPath)}` : ''}`)
      return
    }
    if (!pw) return
    if (msg.type === 'started') return
    if (msg.type === 'start-failed') {
      if (!pw.stopped) {
        log.warn(`tail-file start failed for ${path.basename(pw.jsonlPath)}: ${msg.error || 'unknown error'}`)
        retireJsonlTail(pw, `start failed for ${path.basename(pw.jsonlPath)}`, {
          healthKind: 'start-failed',
          healthDetail: { error: msg.error || 'unknown error' },
        })
      }
      return
    }
    if (msg.type === 'error') {
      log.warn(`JSONL ingester error for ${path.basename(pw.jsonlPath)}: ${msg.error || 'unknown error'}`)
      retireJsonlTail(pw, `ingester error for ${path.basename(pw.jsonlPath)}`, {
        healthKind: 'error',
        healthDetail: { error: msg.error || 'unknown error' },
      })
      return
    }
    if (msg.type === 'renamed' || msg.type === 'truncated') {
      const entry = cursors[pw.sessionId] || (cursors[pw.sessionId] = {})
      entry.offset = 0
      scheduleCursorSave()
      refreshIngestionCaughtUp()
      return
    }
    if (msg.type === 'batch') {
      pw.pendingDeliveries += 1
      const result = processJsonlChildOutputs(pw, msg.outputs || [])
      let delivered = result
      if (result instanceof Promise) {
        try { delivered = await result } catch (error) {
          log.warn(`native subagent delivery for ${pw.sessionId} failed: ${error.message}`)
          delivered = false
        }
        if (pw.stopped) return
      }
      pw.pendingDeliveries -= 1
      pw.lastDeliveryOk = delivered
      try {
        sendJsonlIngesterMessage({ type: 'ack', watchId: pw.watchId, seq: msg.seq, ok: delivered })
      } catch (e) {
        // Child IPC failed; retire this watcher so a later sync can recreate it.
        log.warn(`JSONL ingester ack failed for ${path.basename(pw.jsonlPath)}: ${e?.message || e}`)
        retireJsonlTail(pw, `ack failed for ${path.basename(pw.jsonlPath)}`, {
          healthKind: 'ack-failed',
          healthDetail: { error: e?.message || String(e) },
        })
        return
      }
      if (!delivered) {
        retireJsonlTail(pw, `delivery failed for ${path.basename(pw.jsonlPath)}`, {
          healthKind: 'delivery-failed',
          healthDetail: { reason: 'activity delivery failed' },
        })
        return
      }
      if (pw.pendingDeliveries === 0 && pw.pendingFlushOffset != null) {
        const offset = pw.pendingFlushOffset
        pw.pendingFlushOffset = null
        updateJsonlCursorFromTail(pw, offset)
        scheduleJsonlTailIdle(pw)
      }
      return
    }
    if (msg.type === 'flush') {
      const firstCompletedSnapshot = !pw.statusSnapshot && msg.completedTurnNow === true
      pw.statusSnapshot = { offset: msg.offset, completed: msg.completedTurnNow === true,
        completedAtMs: msg.completedTurnNow === true && Number.isFinite(msg.completedAtMs) ? msg.completedAtMs : null }
      if (!pw.lastDeliveryOk) {
        log.warn(`not advancing cursor for ${path.basename(pw.jsonlPath)}; activity delivery failed`)
        return
      }
      if (pw.pendingDeliveries > 0) {
        pw.pendingFlushOffset = msg.offset
        return
      }
      maybeCompleteDisplayCatchup(pw, msg.offset)
      updateJsonlCursorFromTail(pw, msg.offset)
      scheduleJsonlTailIdle(pw)
      if (firstCompletedSnapshot && pw.primaryAgentId && pw.desiredLive && !pw.nativeSubagent) {
        onWatcherCaughtUp?.(pw.primaryAgentId)
      }
    }
  }
}

export function createJsonlIngestor({
  configDir,
  cursorsFile,
  // What the Muse history walk has already emitted, per session file, so a
  // restart walks only files that are new or grew (see bin/fleet-jsonl-ingester.mjs
  // museHistoryResumePoint).
  museHistoryFile = path.join(path.dirname(cursorsFile), 'daemon-muse-history.json'),
  projectsDir,
  daemonDir,
  log,
  sendMsg,
  sendMsgWithReply,
  isConnected,
  isServerReady,
  getAgents,
  listSessions,
  selectAgentKind,
  harnessAdapters,
  jsonlTranscriptRoots = null,
  // daemon.yaml's `accounts:`; each Claude account's config root holds lanes.
  accounts,
  permissionLedger,
  bufferActivity,
  bufferHistoricalActivity = bufferActivity,
  activityDeliveryCounters = null,
  editOperationStore = null,
  recordMintMarker = null,
  resolveMintFacts = null,
  machineId = null,
  envName = null,
  daemonKey = null,
  forkProcess = fork,
  watchTree = (root, onChange) => fs.watch(root, { recursive: true, persistent: true }, onChange),
  jsonlTailIdleMs = 10 * 60 * 1000,
  nowMs = () => Date.now(),
  random = Math.random,
  resolveSessionBase = resolveClaudeSessionBase,
  museSessionsRoot = path.join(os.homedir(), '.local', 'share', 'muse', 'sessions'),
  museSessionIndexPath = path.join(os.homedir(), '.local', 'share', 'muse', 'session-index.db'),
  getAdmit = null,
  onWatcherCaughtUp = null,
  // Walk backpressure: the child is stop-and-wait (one job-batch per job-ack),
  // so delaying the ack pauses the history walk without any child change. When
  // set, batches carrying activities wait for the outbox to drain before they
  // are acked. Null disables the gate (previous behavior).
  getOutboxDepth = null,
  outboxBackpressurePauseAt = OUTBOX_BACKPRESSURE_PAUSE_AT,
  outboxBackpressureResumeAt = OUTBOX_BACKPRESSURE_RESUME_AT,
  backpressurePollMs = 1000,
  backpressureSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
}) {
  const configuredTranscriptRoots = jsonlTranscriptRoots == null ? null : [...new Set(jsonlTranscriptRoots.map(root => path.resolve(root)))]
  if (configuredTranscriptRoots && !configuredTranscriptRoots.length) {
    throw new Error('jsonlTranscriptRoots must contain at least one transcript directory')
  }

  function transcriptPathAllowed(candidate) {
    if (configuredTranscriptRoots === null) return true
    let actual
    try { actual = fs.realpathSync(candidate) } catch { return false }
    return configuredTranscriptRoots.some(root => {
      let actualRoot
      try { actualRoot = fs.realpathSync(root) } catch { return false }
      const relative = path.relative(actualRoot, actual)
      return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
    })
  }

  // ---------- cursor persistence ----------

  function loadCursors() {
    if (!fs.existsSync(cursorsFile)) return {}
    try { return JSON.parse(fs.readFileSync(cursorsFile, 'utf8')) }
    catch (e) { log.warn(`corrupt cursors file, resetting: ${e.message}`); return {} }
  }
  function saveCursors() {
    if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true })
    try { fs.writeFileSync(cursorsFile, JSON.stringify(cursors, null, 2)) }
    catch (e) {
      // Cursor persistence failure is surfaced in logs; ingestion continues from memory.
      log.error(`cursor save failed: ${e.message}`)
    }
  }
  let cursors = loadCursors() // { sessionId: { inode, offset } }

  // { jsonlPath: { ino, size, mtimeMs, headLength, head, tailStart, tail, emittedThrough } }
  function loadMuseHistory() {
    if (!fs.existsSync(museHistoryFile)) return {}
    try { return JSON.parse(fs.readFileSync(museHistoryFile, 'utf8')) }
    catch (e) { log.warn(`corrupt Muse history progress file ${museHistoryFile}, walking all history again: ${e.message}`); return {} }
  }
  function saveMuseHistory() {
    const tmp = `${museHistoryFile}.tmp`
    try {
      fs.mkdirSync(path.dirname(museHistoryFile), { recursive: true })
      // Synced before the rename, so the file is never a truncated or empty
      // one after a crash: either the old progress or the new, both of which
      // only name records already handed to the outbox.
      const fd = fs.openSync(tmp, 'w')
      try {
        fs.writeSync(fd, JSON.stringify(museHistory))
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(tmp, museHistoryFile)
    } catch (e) {
      // Lost progress costs a longer walk at the next start, nothing more.
      log.error(`Muse history progress save to ${museHistoryFile} failed: ${e.message}`)
    }
  }
  let museHistory = loadMuseHistory()
  let _museHistorySaveTimer = null
  function scheduleMuseHistorySave() {
    if (_museHistorySaveTimer) return
    _museHistorySaveTimer = setTimeout(() => { _museHistorySaveTimer = null; saveMuseHistory() }, 2000)
  }
  const nativeSubagentDescriptors = new Map()
  const reportedNativeSubagents = new Set()
  const pendingNativeSubagentPaths = new Set()

  // Cursor keys this daemon owns, mapped to their fleet id. The only reader is
  // the native-subagent parent lookup, which suffix-matches a parent session id
  // against every cursor key. The cursors map reaches thousands of entries, so
  // rebuilding an entries array per lookup dominated the daemon: against a live
  // 6509-entry map a lookup cost 34ms, of which Object.entries alone was 32ms.
  // Ownership is decided in exactly three places, each of which re-indexes here.
  const ownedFleetIdByCursorKey = new Map()
  function indexCursorOwnership(sessionId, entry) {
    const fleetId = jsonlOwnershipState(entry, daemonKey) === 'mine' ? entry?.owner?.fleet_id : null
    if (fleetId) ownedFleetIdByCursorKey.set(sessionId, fleetId)
    else ownedFleetIdByCursorKey.delete(sessionId)
  }
  for (const [sessionId, entry] of Object.entries(cursors)) indexCursorOwnership(sessionId, entry)

  // Throttle saveCursors — flush at most once per 2s.
  let _cursorSaveTimer = null
  function scheduleCursorSave() {
    if (_cursorSaveTimer) return
    _cursorSaveTimer = setTimeout(() => { _cursorSaveTimer = null; saveCursors() }, 2000)
  }

  function recordSessionIdentity(input) {
    const fleetId = input?.fleet_id
    const sessionId = ledgerSessionId(input)
    if (!fleetId || !sessionId || !permissionLedger?.setSessionSync) return
    // Collaboration subagent rollouts inherit the parent fleet login but are
    // not independently resumable fleet seats. Watching their activity is
    // valid; replacing the parent's durable resume identity with them is not.
    if (input.harness_kind === 'codex' && !codexRolloutIsTopLevel(input.jsonl_path)) return
    try {
      permissionLedger.setSessionSync(fleetId, {
        sessionId,
        sessionKind: input.harness_kind,
        sessionPath: input.jsonl_path,
        tmuxSession: input.tmux_session,
        model: input.model,
        machineId: input.machine_id || machineId,
        envName: input.env_name || envName,
        daemonKey: input.daemon_key || daemonKey,
        cwd: input.cwd,
        friendlyName: input.friendly_name,
      })
    } catch (e) {
      log.error(`daemon ledger session identity write failed for ${fleetId}: ${e.message}`)
      sendMsg({
        type: 'daemon-warning',
        warning: 'daemon-ledger-session-identity-write-failed',
        fleet_id: fleetId,
        session_id: sessionId,
        error: e?.message || String(e),
      })
    }
  }

  function cleanString(value) {
    const text = String(value || '').trim()
    return text || null
  }

  function modelFromMintFacts(facts) {
    return cleanString(facts?.processState?.model)
      || cleanString(facts?.launchRecipe?.modelSpec?.id)
      || cleanString(facts?.launchRecipe?.model)
      || null
  }

  function markerIdentityFromMintFacts(marker, facts, { sessionId, jsonlPath, harnessKind } = {}) {
    return {
      fleet_id: marker.fleet_id,
      session_id: marker.session_id || sessionId,
      harness_kind: marker.harness_kind || harnessKind,
      jsonl_path: jsonlPath,
      tmux_session: marker.tmux_session,
      model: marker.model || modelFromMintFacts(facts),
      cwd: marker.cwd,
      friendly_name: marker.friendly_name,
      machine_id: marker.machine_id,
      env_name: marker.env_name,
      daemon_key: marker.daemon_key,
    }
  }

  function persistLocalMarkerBinding(marker, { sessionId, jsonlPath, harnessKind } = {}) {
    if (!marker?.mint_id) return
    let bindingError = null
    try {
      recordMintMarker?.({
        ...marker,
        session_id: ledgerSessionId({
          session_id: marker.session_id || sessionId,
          harness_kind: marker.harness_kind || harnessKind,
          jsonl_path: jsonlPath,
        }),
        session_path: jsonlPath,
        harness_kind: marker.harness_kind || harnessKind,
      })
    } catch (e) {
      bindingError = e?.message || String(e)
      sendMsg({
        type: 'daemon-warning',
        warning: 'local-login-marker-binding-failed',
        mint_id: marker.mint_id,
        fleet_id: marker.fleet_id || null,
        session_id: marker.session_id || sessionId || null,
        error: bindingError,
      })
    }
    if (marker.fleet_id) {
      let facts = null
      try {
        facts = resolveMintFacts?.(marker) || null
      } catch (e) {
        sendMsg({
          type: 'daemon-warning',
          warning: 'daemon-mint-facts-lookup-failed',
          mint_id: marker.mint_id,
          fleet_id: marker.fleet_id,
          error: e?.message || String(e),
        })
      }
      recordSessionIdentity(markerIdentityFromMintFacts(marker, facts, { sessionId, jsonlPath, harnessKind }))
    }
    return bindingError
  }

  function setJsonlOwnership(pw, state, marker = null) {
    const entry = cursors[pw.sessionId] || (cursors[pw.sessionId] = {})
    const prev = jsonlOwnershipState(entry, daemonKey)
    entry.owner = {
      state,
      daemon_key: marker?.daemon_key || entry.owner?.daemon_key || daemonKey || null,
      mint_id: marker?.mint_id || entry.owner?.mint_id || null,
      fleet_id: marker?.fleet_id || entry.owner?.fleet_id || null,
      decided_at: new Date().toISOString(),
    }
    indexCursorOwnership(pw.sessionId, entry)
    pw.ownershipState = state
    if (state === 'mine' && marker) {
      if (marker.fleet_id) {
        pw.primaryAgentId = marker.fleet_id
        agentPaths.set(marker.fleet_id, pw.jsonlPath)
        try {
          sendJsonlIngesterMessage({
            type: 'update',
            watchId: pw.watchId,
            agentId: pw.primaryAgentId,
            harnessKind: pw.harnessKind,
            terminalChat: !!pw.terminalChat,
            backfillSearch: !!pw.backfillSearch,
          })
        } catch (e) {
          // Best-effort child IPC: ownership is persisted and stale children respawn.
          log.warn(`JSONL ingester ownership update failed for ${path.basename(pw.jsonlPath)}: ${e?.message || e}`)
        }
      }
      const bindingError = persistLocalMarkerBinding(marker, {
        sessionId: pw.sessionId,
        jsonlPath: pw.jsonlPath,
        harnessKind: pw.harnessKind,
      })
      if (bindingError) entry.owner.binding_error = bindingError
      if (prev !== 'mine' && isConnected() && pw.primaryAgentId) {
        sendActivityHealth(pw.primaryAgentId, {
          state: ACTIVITY_HEALTH_OK,
          boundary: ACTIVITY_HEALTH_BOUNDARIES.WATCH_ATTACHED,
          reason: `${pw.harnessKind} watcher ownership confirmed`,
          lastKnownGoodAt: new Date().toISOString(),
          sessionId: pw.sessionId,
          jsonlPath: pw.jsonlPath,
        })
      }
    }
    if (state === 'mine') startOwnedJsonlBackfill(pw)
    if (state === 'ignore') stopJsonlTail(pw, `foreign login marker for ${path.basename(pw.jsonlPath)}`)
    scheduleCursorSave()
  }

  function startOwnedJsonlBackfill(pw) {
    if (!pw?.backfillSearch || pw.ownershipState !== 'mine') return
    backfillSearchEntries(pw.primaryAgentId, pw.jsonlPath, pw.sessionId, pw.harnessKind)
  }

  function applyLoginMarkerOwnership(pw, marker) {
    const existing = jsonlOwnershipState(cursors[pw.sessionId], daemonKey)
    if (existing !== 'unknown' || !marker) return existing
    const state = classifyLoginMarkerOwner(marker, daemonKey)
    if (state !== 'unknown') setJsonlOwnership(pw, state, marker)
    return state
  }

  function syncSessionIdentityNamesFromAgents(agentList = getAgents()) {
    for (const agent of agentList || []) {
      if (!agent?.id || !agent?.friendly_name) continue
      try {
        permissionLedger?.setSessionSync?.(agent.id, { friendlyName: agent.friendly_name })
      } catch (e) {
        // Friendly-name sync is display-only; session identity writes fail loudly elsewhere.
        log.warn(`daemon ledger friendly-name sync failed for ${agent.id}: ${e.message}`)
      }
    }
  }

  function isIngestionCaughtUp() {
    if (searchBackfillJobs.size > 0) return false
    for (const pw of pathWatchers.values()) {
      if (!pw || pw.stopped) continue
      if (pw.pendingDeliveries > 0 || pw.pendingFlushOffset != null) return false
      let size
      try { size = fs.statSync(pw.jsonlPath).size } catch { continue }
      const offset = cursors[pw.sessionId]?.offset ?? pw.lastSavedOffset ?? 0
      if (offset < size) return false
    }
    return true
  }

  function refreshIngestionCaughtUp() {
    // Session identity now lives in the daemon ledger. Liveness checks that need
    // "caught up" should use the daemon's runtime state, not a sidecar file.
  }

  let _jsonlIngester = null
  let _jsonlIngesterRestartTimer = null
  let _jsonlIngesterRestartPending = false
  let _shuttingDown = false
  let watcherGeneration = 0
  let fullSyncPending = false
  const pathWatchers = new Map()    // jsonlPath -> child-backed watcher state
  const agentPaths = new Map()      // agentId -> jsonlPath
  const jsonlRootWatchers = new Map() // transcript root -> watcher
  const jsonlPathGenerations = new Map() // jsonlPath -> root notification generation
  const childWatchers = new Map() // watchId -> path watcher state
  const searchBackfillJobs = new Map() // jobId -> { sessionId, jsonlPath }
  const searchBackfillPendingBySession = new Set()
  const sessionWatcherSyncRunner = createCoalescedSyncRunner(
    ({ input, generation }) => syncSessionWatchersOnce(input, generation),
  )

  function startJsonlIngester() {
    if (_jsonlIngester) {
      if (_jsonlIngester.connected !== false && !_jsonlIngester.killed) return _jsonlIngester
      log.warn('JSONL ingester stale child handle found; resyncing live session tails')
      _jsonlIngester = null
      handleJsonlIngesterExit('stale-ipc', null)
    }
    const script = path.join(daemonDir, 'fleet-jsonl-ingester.mjs')
    if (!fs.existsSync(script)) throw new Error(`JSONL ingester child missing: ${script}`)
    let child
    try {
      child = forkProcess(script, [], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
      _jsonlIngester = child
    } catch (e) {
      _jsonlIngester = null
      throw e
    }
    let downHandled = false
    const noteDown = (code, signal) => {
      if (downHandled) return
      downHandled = true
      if (_jsonlIngester === child) _jsonlIngester = null
      handleJsonlIngesterExit(code, signal)
    }
    child.stderr?.on?.('data', chunk => {
      const text = String(chunk || '').trim()
      if (text) log.warn(`JSONL ingester stderr: ${text}`)
    })
    child.on('message', handleJsonlIngesterMessage)
    child.on('exit', (code, signal) => {
      noteDown(code, signal)
    })
    child.on('close', (code, signal) => {
      noteDown(code ?? 'close', signal)
    })
    child.on('disconnect', () => {
      noteDown('disconnect', null)
    })
    child.on('error', (e) => {
      if (isClosedIpcError(e)) {
        if (!downHandled) log.warn(`JSONL ingester child IPC closed: ${e.message}`)
        noteDown(e.code || 'ipc-closed', null)
        return
      }
      log.warn(`JSONL ingester child error: ${e.message}`)
    })
    return child
  }

  function handleJsonlIngesterExit(code, signal) {
    if (_shuttingDown) return
    _jsonlIngesterRestartPending = true
    activityDeliveryCounters?.record?.('jsonlIngesterDown', { type: 'jsonl-ingester' }, 1, {
      error: `code=${code ?? 'null'} signal=${signal ?? 'null'}`,
    })
    log.warn(`JSONL ingester exited code=${code ?? 'null'} signal=${signal ?? 'null'}; resyncing live session tails`)
    for (const [, pw] of childWatchers) {
      pw.stopped = true
      if (pathWatchers.get(pw.jsonlPath) === pw) {
        pathWatchers.delete(pw.jsonlPath)
      }
    }
    childWatchers.clear()
    agentPaths.clear()
    if (!_jsonlIngesterRestartTimer) {
      _jsonlIngesterRestartTimer = setTimeout(() => {
        _jsonlIngesterRestartTimer = null
        if (isServerReady()) {
          resumeJsonlIngesterAfterServerReady()
        }
      }, 1000)
    }
  }

  function sendJsonlIngesterMessage(msg) {
    const child = _jsonlIngester
    if (!child || child.connected === false || child.killed) {
      const error = new Error('JSONL ingester IPC is not open')
      error.code = 'ERR_IPC_CHANNEL_CLOSED'
      if (child && _jsonlIngester === child) {
        _jsonlIngester = null
        handleJsonlIngesterExit('ipc-closed', null)
      }
      throw error
    }
    try {
      return child.send?.(msg)
    } catch (e) {
      if (isClosedIpcError(e) && _jsonlIngester === child) {
        _jsonlIngester = null
        try { child.kill?.() } catch {
          // Best-effort cleanup of a stale child handle.
        }
        handleJsonlIngesterExit(e.code || 'ipc-closed', null)
      }
      throw e
    }
  }

  function resumeJsonlIngesterAfterServerReady() {
    if (!_jsonlIngesterRestartPending || _shuttingDown || !isServerReady()) return false
    _jsonlIngesterRestartPending = false
    retryPendingJsonlBackfillJobs()
    void syncSessionWatchers(getAgents()).catch(e => {
      _jsonlIngesterRestartPending = true
      log.error(`syncSessionWatchers after ingester exit failed: ${e.stack || e.message}`)
    })
    return true
  }

  function retryPendingNativeSubagents() {
    if (pendingNativeSubagentPaths.size === 0 || !isServerReady()) return false
    const paths = [...pendingNativeSubagentPaths]
    void syncSessionWatchers({ agentList: getAgents(), paths })
      .catch(e => log.error(`native subagent retry failed: ${e.stack || e.message}`))
    return true
  }

  function retryPendingJsonlBackfillJobs() {
    const jobs = [...searchBackfillJobs.values()]
    if (jobs.length === 0) return
    log.warn(`retrying ${jobs.length} JSONL backfill job(s) after ingester exit`)
    for (const job of jobs) {
      startJsonlBackfillJob({
        ...job,
        ...(job.kind === 'prior' ? { cursors } : {}),
      })
    }
  }

  function sendActivityHealth(agent, patch) {
    const agentId = typeof agent === 'string' ? agent : agent?.id
    if (!agentId) return
    sendMsg({
      type: 'activity-health',
      agent_id: agentId,
      state: patch.state,
      boundary: patch.boundary,
      reason: patch.reason || null,
      ts: patch.ts || new Date().toISOString(),
      last_known_good_at: patch.lastKnownGoodAt || null,
      last_activity_at: patch.lastActivityAt || null,
    })
  }

  // Edit attribution: remember which agent most recently Edited/Wrote each file
  // (by canonical absolute path), so a proposal can be attributed to the
  // agent whose edit triggered the build. Keyed by realpath where resolvable.
  /** @type {Map<string, { agentId: string, ts: number }>} absPath → editor */
  const _lastEditor = new Map()
  function canonPath(p) {
    try { return fs.realpathSync(p) } catch { return p }
  }
  function recordEdit(agentId, filePath, operation = null, workdir = null) {
    if (!agentId || !filePath) return
    const agent = getAgents().find(item => item.id === agentId)
    const cwd = workdir || agent?.cwd
    const absolute = path.isAbsolute(filePath) ? filePath : (cwd ? path.resolve(cwd, filePath) : null)
    if (!absolute) return
    if (editOperationStore && operation?.operation_id) { editOperationStore.record(agentId, canonPath(absolute), operation); return }
    _lastEditor.set(canonPath(absolute), { agentId, operation, ts: Date.now() })
  }
  // Shell commands that name a file. An agent that rewrites a file from a
  // shell (python, sed -i, a heredoc) leaves no Edit/Write record, so without
  // this its save is attributed to nobody and its build card reaches nobody.
  // Consulted only when no Edit/Write record matches.
  /** @type {{ agentId: string, cwd: string|null, command: string, ts: number }[]} */
  const _recentCommands = []
  // Only a command that can write a file counts. A read (`git log`, `cat`, `rg`)
  // in a project's directory credited the next save there to whoever read it:
  // card-wrap-owner ran `git log` in nsw-precision-nov05 and received the build
  // cards for Dan's browser edits (2026-11-11).
  function recordCommand(agentId, command, workdir = null) {
    if (!agentId || typeof command !== 'string' || !command) return
    if (workdir != null && typeof workdir !== 'string') return
    const agent = getAgents().find(item => item.id === agentId)
    // Shell tools can execute outside the process binding's launch directory.
    // Relative workdirs, like relative cd commands, start from that binding.
    let cwd = workdir
      ? (path.isAbsolute(workdir) ? workdir : (agent?.cwd ? path.resolve(agent.cwd, workdir) : null))
      : agent?.cwd
    const now = Date.now()
    const directories = []
    for (const part of shellAttributionParts(command)) {
      const words = [...part.words]
      // These shell prefixes introduce a command; they are not its executable.
      // We retain possible writes without attempting to evaluate conditions.
      while (/^(?:if|then|elif|else|do|while|until|!|\{)$/.test(words[0] || '')) words.shift()
      while (/^\w+=/.test(words[0] || '')) words.shift()
      if (words[0] === 'env' || words[0] === 'command' || words[0] === 'exec') words.shift()
      while (/^\w+=/.test(words[0] || '')) words.shift()
      const executable = path.basename(words[0] || '')
      if (/^(?:sh|bash|zsh)$/.test(executable)) {
        const flag = words.findIndex(word => /^-[a-z]*c$/.test(word))
        if (flag > 0 && words[flag + 1]) recordCommand(agentId, words[flag + 1], cwd)
      }
      if (executable === 'cd' && words[1]) {
        const target = words.at(-1).replace(/^~(?=\/|$)/, os.homedir())
        cwd = path.resolve(cwd || os.homedir(), target)
      }
      // Retain script attribution, but never borrow its write capability for
      // an adjacent sed/cat/rg read. Quoted search text is not an executable.
      const writer = /^(?:python(?:3(?:\.\d+)*)?|node|ruby|tee|mv|cp|rm|rsync|patch|apply_patch|truncate|touch|ln)$/.test(executable)
        || (/^(?:sed|perl)$/.test(executable) && words.slice(1).some(word => /^-[^-]*i/.test(word)))
        || (executable === 'git' && /^(?:checkout|restore|apply|am|merge|pull|reset|stash|cherry-pick|rebase|switch|mv|rm)$/.test(words[1] || ''))
      // A heredoc creating a script names the script's targets in its body: an
      // agent that writes fix_coldread.py through `cat` and runs it leaves no
      // Edit/Write, and the run names only the script. The body is retained
      // so the settle the script's run commits matches, the same as a stdin
      // script's body. Only script outputs qualify — a heredoc creating a
      // note or document names its outputs alone, never its content.
      const createsScript = !writer && part.body
        && part.outputs.some(output => /\.(?:py|pyw|sh|bash|zsh|js|mjs|cjs|rb|pl)$/i.test(output))
      const names = writer ? [...words.slice(1), part.body, ...part.outputs]
        : createsScript ? [part.body, ...part.outputs] : part.outputs
      if (names.length) _recentCommands.push({ agentId, cwd: cwd ? canonPath(cwd) : null, command: names.join('\n'), ts: now })
      if (part.end === '(') directories.push(cwd)
      if (part.end === ')') cwd = directories.pop() ?? cwd
    }
    while (_recentCommands.length && (now - _recentCommands[0].ts > EDIT_ATTRIBUTION_WINDOW_MS || _recentCommands.length > 500)) _recentCommands.shift()
  }
  function commandNames(entry, absPath) {
    // A relative name must not match the tail of an absolute path in another
    // directory (nor a longer filename). Script string literals still match.
    const names = target => new RegExp(`(?:^|[^\\w./-])${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^\\w./-])`).test(entry.command)
    if (names(absPath)) return true
    if (!entry.cwd) return false
    const rel = path.relative(entry.cwd, absPath)
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel) && (names(rel) || names('./' + rel))
  }
  // Resolve the agents whose unconsumed edits one settle committed: an
  // Edit/Write record first, then a shell command naming the file. Returns
  // matches oldest-first, or [] when none match.
  //
  // A record credits exactly one settle. `settleEditors` consumes what a
  // settle committed, and a consumed record is skipped here, so an earlier
  // agent's edit never stamps a later settle of the same file. With nothing
  // unconsumed the answer is [] and the trailer says unknown.
  //
  // `contents` (absolute path -> committed text, or null for a path the
  // settle deletes) narrows a recorded operation to one whose content the
  // settle actually committed; see `committedChange`. A path absent from
  // `contents`, and a record carrying no content hashes, match by file.
  const EDIT_ATTRIBUTION_WINDOW_MS = 10 * 60 * 1000
  function resolveEditor(absPaths, { contents = null } = {}) {
    return unconsumedEditors(absPaths.map(canonPath), contents).map(({ agentId, ts, operation, match }) => ({ agentId, ts, ...(operation ? { operation } : {}), ...(match ? { match } : {}) }))
  }
  function unconsumedEditors(paths, contents) {
    const now = Date.now()
    const committed = (p, operation) => committedChange(operation, p, contents && contents.has(p) ? contents.get(p) : undefined)
    if (editOperationStore) {
      const stored = editOperationStore.pendingForPaths(paths, { sinceMs: now - EDIT_ATTRIBUTION_WINDOW_MS })
        .map(row => ({ ...row, match: committed(row.path, row.operation) }))
        .filter(row => row.match)
      if (stored.length) return stored.map(row => ({ ...row, consume: revision => editOperationStore.settle([row.operationId], revision) }))
    }
    let best = null
    for (const p of paths) {
      const rec = _lastEditor.get(p)
      if (!rec || rec.settledRevision || now - rec.ts > EDIT_ATTRIBUTION_WINDOW_MS) continue
      const match = committed(p, rec.operation)
      if (!match) continue
      const rank = (match === 'content') - (best?.match === 'content')
      if (!best || rank > 0 || (rank === 0 && rec.ts > best.rec.ts)) best = { rec, match }
    }
    if (best) {
      const { rec, match } = best
      return [{ agentId: rec.agentId, ts: rec.ts, operation: rec.operation, match, consume: revision => { rec.settledRevision = String(revision) } }]
    }
    for (let i = _recentCommands.length - 1; i >= 0; i--) {
      const entry = _recentCommands[i]
      if (now - entry.ts > EDIT_ATTRIBUTION_WINDOW_MS) break
      if (entry.settledRevision) continue
      if (paths.some(p => commandNames(entry, p))) return [{ agentId: entry.agentId, ts: entry.ts, consume: revision => { entry.settledRevision = String(revision) } }]
    }
    return []
  }
  // Mark every record `resolveEditor` would answer for this settle as
  // consumed by `revision`. Returns the agents it consumed, oldest-first.
  function settleEditors(absPaths, { contents = null, revision } = {}) {
    if (!revision) return []
    const found = unconsumedEditors(absPaths.map(canonPath), contents)
    for (const rec of found) rec.consume(revision)
    return found.map(rec => rec.agentId)
  }
  // The absolute paths `resolveEditor` could answer for, so a caller reads
  // committed content only for files somebody has an unconsumed record on.
  function editedPaths(absPaths) {
    const now = Date.now()
    const paths = absPaths.map(canonPath)
    const stored = editOperationStore
      ? new Set(editOperationStore.pendingForPaths(paths, { sinceMs: now - EDIT_ATTRIBUTION_WINDOW_MS }).map(row => row.path))
      : new Set()
    return paths.filter(p => {
      if (stored.has(p)) return true
      const rec = _lastEditor.get(p)
      return !!rec && !rec.settledRevision && now - rec.ts <= EDIT_ATTRIBUTION_WINDOW_MS && !!rec.operation?.changes
    })
  }
  // The committed-revision lookups the source sync calls: `members` are
  // project-relative, `readContent(member)` answers the bytes the settle
  // committed (null when it deletes the file). Content is read only for
  // members that have a content-bearing unconsumed record.
  async function committedContents(sourceDir, members, readContent) {
    const byAbsolute = new Map(members.map(rel => [canonPath(path.resolve(sourceDir, rel)), rel]))
    const contents = new Map()
    if (typeof readContent !== 'function') return { paths: [...byAbsolute.keys()], contents }
    for (const absolute of editedPaths([...byAbsolute.keys()])) {
      const rel = byAbsolute.get(absolute)
      if (rel == null) continue
      let content = null
      try { content = await readContent(rel) } catch { content = null }
      contents.set(absolute, typeof content === 'string' ? content : null)
    }
    return { paths: [...byAbsolute.keys()], contents }
  }
  async function resolveCommittedEditor(sourceDir, members, readContent) {
    if (!sourceDir || !Array.isArray(members) || members.length === 0) return null
    const { paths, contents } = await committedContents(sourceDir, members, readContent)
    const found = resolveEditor(paths, { contents })
    // A record matched by its content outranks one matched only by file name
    // (no hashes, a deletion, or boilerplate-only lines); newest wins within.
    const credited = found.filter(rec => rec.match === 'content')
    const pick = credited.length ? credited : found
    return pick.length ? pick[pick.length - 1].agentId : null
  }
  async function settleCommittedEdits(sourceDir, members, readContent, revision) {
    if (!sourceDir || !Array.isArray(members) || members.length === 0 || !revision) return []
    const { paths, contents } = await committedContents(sourceDir, members, readContent)
    return settleEditors(paths, { contents, revision })
  }

  async function syncSessionWatchers(input) {
    if (_shuttingDown || !isConnected() || !isServerReady()) return
    // The latest roster can replace an earlier roster, but discovered paths
    // and a request for a full sweep must survive that coalescing.
    for (const jsonlPath of input?.paths || []) _pendingJsonlPathSync.add(path.resolve(jsonlPath))
    if (!Array.isArray(input?.paths) && !input?.desiredLiveOnly) fullSyncPending = true
    await sessionWatcherSyncRunner.sync({ input, generation: watcherGeneration })
  }

  function transcriptRoots() {
    if (configuredTranscriptRoots !== null) return configuredTranscriptRoots
    // Lanes launch codex with CODEX_HOME=<agentConfigDir>/codex and claude
    // with CLAUDE_CONFIG_DIR=<agentConfigDir>/claude (agent-launch/index.mjs),
    // where a lane is <configRoot>/<lane> under one of the accounts' config
    // roots (agent-launch/claude-center.mjs). Their sessions, and the native
    // subagent transcripts beside them, live outside the default roots, so
    // scan the existing lane roots too.
    const laneRoots = []
    for (const lanesBase of claudeAccountConfigRoots({ accounts })) {
      let lanes = []
      try { lanes = fs.readdirSync(lanesBase) } catch { continue } // no lanes for this center
      for (const lane of lanes) {
        for (const sessionsDir of [path.join(lanesBase, lane, 'codex', 'sessions'), path.join(lanesBase, lane, 'claude', 'projects')]) {
          try {
            if (fs.statSync(sessionsDir).isDirectory()) laneRoots.push(sessionsDir)
          } catch { /* lane without this harness's sessions — skip */ }
        }
      }
    }
    return [...new Set([
      projectsDir,
      process.env.CODEX_SESSIONS_DIR || path.join(os.homedir(), '.codex', 'sessions'),
      ...laneRoots,
    ].filter(Boolean).map(p => path.resolve(p)))]
  }

  async function findCursorJsonlPathsUnder(root, cursorIds = null) {
    const out = []
    const stack = [root]
    while (stack.length) {
      const current = stack.pop()
      let entries
      try {
        entries = await fs.promises.readdir(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const full = path.join(current, entry.name)
        if (entry.isDirectory()) {
          stack.push(full)
        } else if (entry.isFile() && entry.name.endsWith('.jsonl') &&
                   (!cursorIds || cursorIds.has(path.basename(entry.name, '.jsonl')))) {
          out.push(full)
        }
      }
    }
    return out
  }

  function inferHarnessKindForJsonlPath(jsonlPath, agent = null) {
    const hinted = agent?.runtimeKind || agent?.metadata?.kind
    if (hinted && harnessAdapters[hinted]) return hinted
    const base = path.basename(jsonlPath)
    if (base.startsWith('rollout-') || jsonlPath.includes(`${path.sep}.codex${path.sep}sessions${path.sep}`)) return 'codex'
    return 'claude'
  }

  async function harnessForJsonlPath(jsonlPath, agent = null) {
    if (agent) {
      try {
        const selected = await selectAgentKind(agent)
        if (harnessAdapters[selected]) return harnessAdapters[selected].activity
      } catch {
        // A ledger row can provide a hint, but it is not the authority for
        // whether this local transcript should be tailed.
      }
    }
    const kind = inferHarnessKindForJsonlPath(jsonlPath, agent)
    const adapter = harnessAdapters[kind]
    if (!adapter) throw new Error(`unknown harness kind "${kind}" for ${jsonlPath}`)
    return adapter.activity
  }

  function agentBySessionPath(agentList = []) {
    const byPath = new Map()
    for (const agent of agentList || []) {
      if (!agent?.session_path || agent.dead || agent.human) continue
      if (agent.daemon_key && daemonKey && agent.daemon_key !== daemonKey) continue
      byPath.set(path.resolve(agent.session_path), agent)
    }
    return byPath
  }

  let _initialJsonlDiscovery = true
  let _forceJsonlDiscovery = false
  async function knownJsonlPaths(agentList = []) {
    const paths = new Set()
    for (const agent of agentList || []) {
      if (agent?.session_path) paths.add(path.resolve(agent.session_path))
    }
    const cursorIds = new Set(Object.keys(cursors))
    const discoverAll = _initialJsonlDiscovery || _forceJsonlDiscovery
    // Consume this sweep's request before yielding. A directory notification
    // arriving during the walk must still request full discovery next time.
    _initialJsonlDiscovery = false
    _forceJsonlDiscovery = false
    for (const root of transcriptRoots()) {
      for (const jsonlPath of await findCursorJsonlPathsUnder(root, discoverAll ? null : cursorIds)) {
        const resolvedPath = path.resolve(jsonlPath)
        paths.add(resolvedPath)
      }
    }
    return paths
  }

  // A Codex session is keyed both bare and as `rollout-<timestamp>-<uuid>`, so
  // the parent session id is matched as a suffix rather than by equality.
  function parentAgentIdForNativeSubagent(descriptor) {
    const exact = ownedFleetIdByCursorKey.get(descriptor.parentSessionId)
    if (exact) return exact
    for (const [cursorSessionId, fleetId] of ownedFleetIdByCursorKey) {
      if (cursorSessionId.endsWith(descriptor.parentSessionId)) return fleetId
    }
    return null
  }

  async function nativeSubagentDescriptorForPath(jsonlPath) {
    if (nativeSubagentDescriptors.has(jsonlPath)) return nativeSubagentDescriptors.get(jsonlPath)
    const first = await readFirstJsonlRecord(jsonlPath)
    if (!first) return null
    const descriptor = nativeSubagentDescriptorFromRecord(first, jsonlPath)
    nativeSubagentDescriptors.set(jsonlPath, descriptor)
    return descriptor
  }

  async function resolveNativeSubagent(jsonlPath, sessionId, isCurrent) {
    const descriptor = await nativeSubagentDescriptorForPath(jsonlPath)
    if (!isCurrent() || !descriptor) return null
    const entry = cursors[sessionId] || (cursors[sessionId] = {})
    if (entry.nativeSubagent?.agent_id) {
      const childId = entry.nativeSubagent.agent_id
      if (!reportedNativeSubagents.has(childId)) {
        const result = await sendMsgWithReply({
          type: 'native-subagent-provenance',
          operation_id: `subagent-provenance:${childId}`,
          parent_agent_id: entry.nativeSubagent.parent_agent_id,
          child_agent_id: childId,
        })
        if (!isCurrent()) return null
        if (result?.agent?.id !== childId) throw new Error('native child provenance was not confirmed')
        reportedNativeSubagents.add(childId)
      }
      return {
        ...descriptor,
        agentId: entry.nativeSubagent.agent_id,
        parentAgentId: entry.nativeSubagent.parent_agent_id,
      }
    }
    // Only a subagent still being written is registered. Discovery reaches
    // every finished child on disk; minting those would fill the roster with
    // children that will never run again. A later write brings one back here.
    let writtenAtMs = 0
    try { writtenAtMs = fs.statSync(jsonlPath).mtimeMs } catch { /* vanished: treated as finished */ }
    if (nowMs() - writtenAtMs > NATIVE_SUBAGENT_LIVE_WINDOW_MS) return { ...descriptor, finished: true }
    const parentAgentId = parentAgentIdForNativeSubagent(descriptor)
    if (!parentAgentId) return { ...descriptor, pendingParent: true }
    const childId = await observeNativeSubagent(sendMsgWithReply, daemonKey, parentAgentId, descriptor)
    if (!isCurrent()) return null
    reportedNativeSubagents.add(childId)
    entry.nativeSubagent = {
      agent_id: childId,
      parent_agent_id: parentAgentId,
    }
    entry.owner = {
      state: 'mine',
      daemon_key: daemonKey,
      fleet_id: childId,
      decided_at: new Date().toISOString(),
    }
    indexCursorOwnership(sessionId, entry)
    scheduleCursorSave()
    return { ...descriptor, agentId: childId, parentAgentId }
  }

  async function syncSessionWatchersOnce(input, generation) {
    const isCurrent = () => generation === watcherGeneration && !_shuttingDown && isConnected() && isServerReady()
    if (!isCurrent()) return
    let agentList = Array.isArray(input) ? input : (input?.agentList || [])
    let requestedPaths = Array.isArray(input?.paths) ? input.paths : null
    const listedSessions = await listSessions()
    if (!isCurrent()) return
    const liveTmuxSessions = new Set(listedSessions?.sessions || [])

    // Account-center changes can move the exact session file while its ledger
    // path still names the old center. Use the resume resolver, never a newest
    // file or a larger watch root. Ownership and fresh turn evidence are still
    // established by the normal tail below.
    agentList = agentList.map(agent => {
      if (agent.dead || agent.human || agent.metadata?.kind !== 'claude' || !agent.session_id
        || !agent.session_path || !liveTmuxSessions.has(agent.tmux_session)
        || (agent.daemon_key && agent.daemon_key !== daemonKey)) return agent
      try { fs.statSync(agent.session_path); return agent } catch (error) {
        if (error.code !== 'ENOENT') return agent // Normal attach reports the stat failure.
      }
      try {
        const { found } = resolveSessionBase(agent.session_id, {
          configuredAgentConfigDir: agentConfigDirForSessionPath(agent.session_path),
          accounts,
        })
        const recoveredPath = found?.sessionPath
        if (!recoveredPath || path.basename(recoveredPath) !== `${agent.session_id}.jsonl`
          || !transcriptPathAllowed(recoveredPath)) return agent
        // The ledger permits only a missing-path relocation of the same exact
        // Claude session; all other identity conflicts continue to refuse.
        permissionLedger?.setSessionSync?.(agent.id, {
          sessionId: agent.session_id, sessionKind: 'claude', sessionPath: recoveredPath,
        })
        const previous = pathWatchers.get(path.resolve(agent.session_path))
        if (previous) retireJsonlTail(previous, 'bound session file moved to its owning account center')
        log.info(`recovered bound Claude transcript: agent=${agent.id} session=${agent.session_id} path=${recoveredPath}`)
        if (requestedPaths?.includes(agent.session_path)) requestedPaths = [...requestedPaths, recoveredPath]
        return { ...agent, session_path: recoveredPath }
      } catch (error) {
        log.error(`bound transcript recovery failed: agent=${agent.id} session=${agent.session_id} path=${agent.session_path}: ${error.message}`)
        return agent
      }
    })
    const agentsByPath = agentBySessionPath(agentList)
    if (input?.desiredLiveOnly) requestedPaths = agentList
      .filter(agent => agent.session_path && liveTmuxSessions.has(agent.tmux_session)
        && (!agent.daemon_key || agent.daemon_key === daemonKey))
      .map(agent => path.resolve(agent.session_path))

    retainJsonlRootWatchers()

    const includeKnownPaths = fullSyncPending || _forceJsonlDiscovery || !requestedPaths
    fullSyncPending = false
    const paths = new Set(includeKnownPaths ? await knownJsonlPaths(agentList) : requestedPaths)
    if (!isCurrent()) return
    for (const jsonlPath of requestedPaths || []) paths.add(jsonlPath)
    for (const jsonlPath of _pendingJsonlPathSync) paths.add(jsonlPath)
    _pendingJsonlPathSync.clear()
    jsonlLoop: for (const jsonlPath of paths) {
      if (!isCurrent()) return
      const resolvedPath = path.resolve(jsonlPath)
      // Bindings, directory notifications and reconnect reconciliation all
      // enter here. None may widen a deployment's explicit transcript roots.
      if (!transcriptPathAllowed(resolvedPath)) continue
      const agent = agentsByPath.get(resolvedPath) || null
      let harness
      try {
        harness = await harnessForJsonlPath(resolvedPath, agent)
      } catch (e) {
        log.error(`activity harness selection failed: ${e.message}`)
        continue
      }
      if (!isCurrent()) return

      const sessionId = sessionIdForJsonlPath(resolvedPath, agent, harness.kind)
      let nativeSubagent = null
      try {
        nativeSubagent = await resolveNativeSubagent(resolvedPath, sessionId, isCurrent)
      } catch (e) {
        if (!isCurrent()) return
        pendingNativeSubagentPaths.add(resolvedPath)
        log.warn(`native subagent registration failed for ${path.basename(resolvedPath)}: ${e?.message || e}`)
        sendMsg({
          type: 'daemon-warning',
          warning: 'native-subagent-registration-failed',
          message: e?.message || String(e),
          jsonl_path: resolvedPath,
        })
        continue
      }
      if (!isCurrent()) return
      if (!nativeSubagent && !agent && requestedPaths) {
        let recentlyCreated = false
        try { recentlyCreated = nowMs() - fs.statSync(resolvedPath).birthtimeMs < 5000 } catch { /* path may vanish */ }
        if (recentlyCreated) {
          const retry = setTimeout(() => scheduleJsonlPathSync(resolvedPath), 250)
          retry.unref?.()
        }
      }
      if (nativeSubagent?.finished) {
        pendingNativeSubagentPaths.delete(resolvedPath)
        continue
      }
      if (nativeSubagent?.pendingParent) {
        pendingNativeSubagentPaths.add(resolvedPath)
        continue
      }
      pendingNativeSubagentPaths.delete(resolvedPath)

      if (pathWatchers.has(resolvedPath)) {
        const pw = pathWatchers.get(resolvedPath)
        if (pw.stopped) {
          pathWatchers.delete(resolvedPath)
        } else {
          const fileSessionId = sessionId
          if (nativeSubagent?.agentId) {
            pw.primaryAgentId = nativeSubagent.agentId
            pw.ownershipState = 'mine'
            pw.nativeSubagent = nativeSubagent
          }
          let currentStat
          try { currentStat = fs.statSync(resolvedPath) } catch (e) {
            if (e?.code === 'ENOENT') {
              retireJsonlTail(pw, `JSONL removed: ${path.basename(resolvedPath)}`)
              continue jsonlLoop
            }
            throw e
          }
          const currentCursor = cursors[fileSessionId]
          if ((pw.statusFileIdentity && (pw.statusFileIdentity.ino !== currentStat.ino || pw.statusFileIdentity.dev !== currentStat.dev)) ||
              (currentCursor?.inode && currentCursor.inode !== currentStat.ino) ||
              (Number.isFinite(currentCursor?.offset) && currentCursor.offset > currentStat.size)) {
            retireJsonlTail(pw, `JSONL rotated: ${path.basename(resolvedPath)}`)
            cursors[fileSessionId] = {
              ...(currentCursor || {}),
              inode: currentStat.ino,
              offset: currentStat.size,
            }
            scheduleCursorSave()
            continue jsonlLoop
          }
          pw.harnessKind = harness.kind
          const wasLive = pw.desiredLive
          pw.desiredLive = !!agent && liveTmuxSessions.has(agent.tmux_session)
          if (!wasLive && pw.desiredLive && !nativeSubagent) {
            retireJsonlTail(pw, 'session became live; initialize current turn evidence')
          }
          pw.terminalChat = terminalChatForTail(harness, nativeSubagent)
          pw.backfillSearch = !!harness.backfillSearch
          const acknowledgedOffset = Number(cursors[fileSessionId]?.offset ?? pw.lastSavedOffset ?? 0)
          if (currentStat.size > acknowledgedOffset) {
            pw.lagObservedAtMs ??= nowMs()
            if (nowMs() - pw.lagObservedAtMs >= 60_000) {
              retireJsonlTail(pw, `JSONL cursor stalled behind file size: ${path.basename(resolvedPath)}`, {
                healthKind: 'tail-error',
                healthDetail: { fileSize: currentStat.size, cursorOffset: acknowledgedOffset },
              })
            }
          } else {
            pw.lagObservedAtMs = null
          }
          if (pw.stopped) {
            // Fall through and replace the stalled watcher from its last
            // acknowledged cursor rather than waiting for another event.
          } else {
          try {
            sendJsonlIngesterMessage({
              type: 'update',
              watchId: pw.watchId,
              agentId: pw.primaryAgentId,
              harnessKind: harness.kind,
              terminalChat: terminalChatForTail(harness, nativeSubagent),
              backfillSearch: !!harness.backfillSearch,
            })
            if (pw.ownershipState === 'mine' && pw.primaryAgentId) {
              sendActivityHealth(pw.primaryAgentId, {
                state: ACTIVITY_HEALTH_OK,
                boundary: ACTIVITY_HEALTH_BOUNDARIES.WATCH_ATTACHED,
                reason: `${harness.kind} watcher updated`,
                lastKnownGoodAt: new Date().toISOString(),
                sessionId: fileSessionId,
                jsonlPath: resolvedPath,
              })
            }
          } catch (e) {
            // Retire this broken tail; other JSONL watchers must keep flowing.
            log.warn(`JSONL ingester update failed for ${path.basename(resolvedPath)}: ${e?.message || e}`)
            retireJsonlTail(pw, `ingester update failed for ${path.basename(jsonlPath)}`)
            sendActivityHealth(pw.primaryAgentId, {
              state: ACTIVITY_HEALTH_UNAVAILABLE,
              boundary: ACTIVITY_HEALTH_BOUNDARIES.WATCH_UPDATE_FAILED,
              reason: e?.message || String(e),
              sessionId: fileSessionId,
              jsonlPath: resolvedPath,
            })
          }
          continue
          }
        }
      }

      // First time watching this JSONL — initialize cursor.
      let stat
      try { stat = fs.statSync(resolvedPath) } catch (e) {
        if (e?.code !== 'ENOENT') {
          sendActivityHealth(agent?.id, {
            state: ACTIVITY_HEALTH_UNAVAILABLE,
            boundary: ACTIVITY_HEALTH_BOUNDARIES.WATCH_STAT_FAILED,
            reason: e?.message || String(e),
            sessionId,
            jsonlPath: resolvedPath,
          })
        }
        continue
      }
      if (jsonlOwnershipState(cursors[sessionId], daemonKey) === 'ignore') continue
      if (agent && harness.kind === 'muse' && jsonlOwnershipState(cursors[sessionId], daemonKey) === 'unknown') {
        const entry = cursors[sessionId] || (cursors[sessionId] = {})
        entry.owner = {
          state: 'mine',
          daemon_key: agent.daemon_key || daemonKey || null,
          fleet_id: agent.id,
          decided_at: new Date().toISOString(),
        }
        indexCursorOwnership(sessionId, entry)
        scheduleCursorSave()
      }
      if (agent && jsonlOwnershipState(cursors[sessionId], daemonKey) === 'mine') {
        agentPaths.set(agent.id, resolvedPath)
      }
      const inode = stat.ino
      const stored = cursors[sessionId]
      let offset
      if (!stored || !Number.isFinite(stored.offset)) {
        offset = 0
      } else if (stored && stored.inode === inode) {
        offset = Math.min(stored.offset, stat.size)
      } else {
        // New file (or rotated): start at EOF for activity cards, but backfill
        // all historical content to the search index.
        offset = stat.size
        // Owner classification may have been written immediately before this
        // first watcher attach. Preserve it so the next daemon restart does not
        // turn the same live session back into an unclassified JSONL.
        cursors[sessionId] = { ...(stored || {}), inode, offset }
        scheduleCursorSave()
      }
      const cursorEntry = cursors[sessionId] || (cursors[sessionId] = {})
      if (offset >= stat.size) {
        if (harness.backfillSearch && jsonlOwnershipState(cursorEntry, daemonKey) === 'mine' && cursorEntry.owner?.fleet_id) {
          backfillSearchEntries(cursorEntry.owner.fleet_id, resolvedPath, sessionId, harness.kind)
        }
        // An owned live session at EOF still needs a direct tail. Relying only
        // on the recursive directory watcher here makes activity delivery
        // silently stop when that coarse watcher misses a nested-file change.
        if (!agent ||
            !liveTmuxSessions.has(agent.tmux_session) ||
            jsonlOwnershipState(cursorEntry, daemonKey) !== 'mine') continue
      }

      try {
        const initialOwnership = jsonlOwnershipState(cursors[sessionId], daemonKey)
        const pwState = startJsonlTail({
          agent,
          jsonlPath: resolvedPath,
          sessionId,
          harness,
          startOffset: offset,
          liveOffset: stat.size,
          statusFileIdentity: { dev: stat.dev, ino: stat.ino },
          ownershipState: initialOwnership,
          nativeSubagent,
          desiredLive: !!agent && liveTmuxSessions.has(agent.tmux_session),
        })
        if (initialOwnership === 'mine') startOwnedJsonlBackfill(pwState)
        pathWatchers.set(resolvedPath, pwState)
        scheduleJsonlTailIdle(pwState)
        if (pwState.ownershipState === 'mine' && pwState.primaryAgentId) {
          sendActivityHealth(pwState.primaryAgentId, {
            state: ACTIVITY_HEALTH_OK,
            boundary: ACTIVITY_HEALTH_BOUNDARIES.WATCH_ATTACHED,
            reason: `${harness.kind} watcher attached`,
            lastKnownGoodAt: new Date().toISOString(),
            sessionId,
            jsonlPath: resolvedPath,
          })
        }

        log.info(`watching ${harness.kind} JSONL ${path.basename(resolvedPath)} @ offset=${offset}`)
      } catch (e) {
        // One failed watcher should not prevent other agents from being watched.
        log.error(`watcher creation failed for ${resolvedPath}: ${e.message}`)
        sendActivityHealth(agent?.id, {
          state: ACTIVITY_HEALTH_UNAVAILABLE,
          boundary: ACTIVITY_HEALTH_BOUNDARIES.WATCH_CREATE_FAILED,
          reason: e?.message || String(e),
          sessionId,
          jsonlPath: resolvedPath,
        })
      }
    }

    for (const aid of [...agentPaths.keys()]) {
      if (!pathWatchers.has(agentPaths.get(aid))) agentPaths.delete(aid)
    }
  }

  function sessionWatcherRosterSignature(agentList) {
    return agentList
      .filter(a => !a.human)
      .map(a => {
        const sessionIds = Array.isArray(a.session_ids) ? [...a.session_ids].sort().join(',') : ''
        return [
          a.id,
          a.dead ? 'dead' : 'live',
          a.session_id || '',
          sessionIds,
          a.cwd || '',
          a.metadata?.kind || '',
          a.runtimeKind || '',
        ].join('\t')
      })
      .sort()
      .join('\n')
  }


  let _jsonlDirSyncTimer = null
  const _pendingJsonlPathSync = new Set()
  let _jsonlPathSyncTimer = null
  function scheduleJsonlPathSync(jsonlPath) {
    _pendingJsonlPathSync.add(path.resolve(jsonlPath))
    if (_jsonlPathSyncTimer) return
    _jsonlPathSyncTimer = setTimeout(() => {
      _jsonlPathSyncTimer = null
      const paths = [..._pendingJsonlPathSync]
      if (!paths.length) return
      void syncSessionWatchers({ agentList: getAgents(), paths })
        .catch(e => log.error(`JSONL path sync failed: ${e.stack || e.message}`))
    }, 50)
  }

  function scheduleJsonlDirSync(reason) {
    if (_jsonlDirSyncTimer) return
    _jsonlDirSyncTimer = setTimeout(() => {
      _jsonlDirSyncTimer = null
      log.info(`JSONL directory change detected (${reason}); syncing live session tails`)
      void syncSessionWatchers(getAgents()).catch(e => log.error(`syncSessionWatchers failed: ${e.stack || e.message}`))
    }, 500)
  }

  function retainJsonlRootWatchers() {
    const roots = new Set(transcriptRoots())
    for (const root of roots) {
      if (jsonlRootWatchers.has(root)) continue
      let watcher
      try {
        watcher = watchTree(root, (_eventType, filename) => {
          if (!filename) {
            _forceJsonlDiscovery = true
            scheduleJsonlDirSync(`ambiguous change under ${path.basename(root)}`)
            return
          }
          const changedPath = path.resolve(root, String(filename))
          if (!changedPath.endsWith('.jsonl')) return
          jsonlPathGenerations.set(changedPath, (jsonlPathGenerations.get(changedPath) || 0) + 1)
          scheduleJsonlPathSync(changedPath)
        })
      } catch (e) {
        log.error(`recursive JSONL root watcher failed for ${root}: ${e?.message || e}`)
        continue
      }
      watcher.on?.('error', e => log.error(`recursive JSONL root watcher failed for ${root}: ${e?.message || e}`))
      jsonlRootWatchers.set(root, watcher)
      log.info(`watching JSONL root ${root}`)
    }
    for (const [root, watcher] of jsonlRootWatchers) {
      if (roots.has(root)) continue
      jsonlRootWatchers.delete(root)
      Promise.resolve(watcher.close()).catch(e => log.warn(`recursive watcher close failed for ${root}: ${e?.message || e}`))
    }
  }

  function startJsonlTail({
    agent = null,
    jsonlPath,
    sessionId,
    harness,
    startOffset,
    liveOffset,
    statusFileIdentity,
    ownershipState = 'unknown',
    nativeSubagent = null,
    desiredLive = false,
  }) {
    startJsonlIngester()
    const initialAgentId = cursors[sessionId]?.owner?.fleet_id || null
    const watchId = `${sessionId}:${initialAgentId || 'unowned'}:${nowMs()}:${random().toString(36).slice(2)}`
    const replayThresholdBytes = Number(process.env.TLDA_JSONL_DISPLAY_REPLAY_MAX_BYTES || DEFAULT_DISPLAY_REPLAY_MAX_BYTES)
    const catchupUntilOffset = catchupReplayBoundary({ startOffset, liveOffset, thresholdBytes: replayThresholdBytes })
    const pw = {
      watchId,
      jsonlPath,
      primaryAgentId: initialAgentId,
      sessionId,
      harnessKind: harness.kind,
      stopped: false,
      lastDeliveryOk: true,
      lastSavedOffset: startOffset,
      lastProgressAtMs: nowMs(),
      idleTimer: null,
      pendingDeliveries: 0,
      pendingFlushOffset: null,
      ownershipState,
      nativeSubagent,
      desiredLive,
      lagObservedAtMs: null,
      terminalChat: terminalChatForTail(harness, nativeSubagent),
      backfillSearch: !!harness.backfillSearch,
      catchupUntilOffset,
      // Display replay has a size threshold; destructive idle eligibility
      // does not. Even a tiny unread history must drain before live turn edges.
      statusLive: startOffset >= liveOffset,
      statusLiveOffset: liveOffset,
      statusHealthy: true,
      statusFileIdentity,
      catchupSuppressed: {},
    }
    if (catchupUntilOffset != null) {
      log.warn(`JSONL display catch-up for ${initialAgentId || path.basename(jsonlPath)}: suppressing backlog display events from offset ${startOffset} to ${catchupUntilOffset}`)
    }
    childWatchers.set(watchId, pw)
    try {
      let forkBrief
      if (nativeSubagent?.fork && !startOffset) {
        const parentDir = path.dirname(path.dirname(jsonlPath))
        const meta = jsonlPath.replace(/\.jsonl$/, '.meta.json')
        const parent = parentDir + '.jsonl'
        if (path.basename(parentDir) === nativeSubagent.parentSessionId &&
            transcriptPathAllowed(parent) && transcriptPathAllowed(meta)) forkBrief = { meta, parent }
      }
      sendJsonlIngesterMessage({
        type: 'watch',
        watchId,
        jsonlPath,
        sessionId,
        agentId: initialAgentId,
        harnessKind: harness.kind,
        startOffset,
        primeStatus: desiredLive && !nativeSubagent,
        nativeSubagent,
        forkBrief,
        terminalChat: terminalChatForTail(harness, nativeSubagent),
        backfillSearch: !!harness.backfillSearch,
      })
    } catch (e) {
      childWatchers.delete(watchId)
      throw e
    }
    refreshIngestionCaughtUp()
    return pw
  }

  const handleJsonlIngesterMessage = createJsonlIngesterMessageHandler({
    log,
    childWatchers,
    cursors,
    scheduleCursorSave,
    refreshIngestionCaughtUp,
    handleJsonlBackfillBatch,
    handleJsonlBackfillSessionComplete,
    handleJsonlBackfillJobDone,
    retireJsonlTail,
    processJsonlChildOutputs,
    sendJsonlIngesterMessage,
    maybeCompleteDisplayCatchup,
    updateJsonlCursorFromTail,
    scheduleJsonlTailIdle,
    onWatcherCaughtUp,
  })

  function countCatchupSuppressed(pw, output) {
    const n = output?.type === 'activity' ? (output.events?.length || 0)
      : output?.type === 'nativeTask' ? (output.events?.length || 0)
        : 1
    pw.catchupSuppressed[output.type] = (pw.catchupSuppressed[output.type] || 0) + n
  }

  function maybeCompleteDisplayCatchup(pw, offset) {
    if (pw.catchupUntilOffset == null || offset < pw.catchupUntilOffset) return
    const summary = Object.entries(pw.catchupSuppressed || {})
      .filter(([, n]) => n > 0)
      .map(([type, n]) => `${type}=${n}`)
      .join(', ')
    log.warn(`JSONL display catch-up complete for ${path.basename(pw.jsonlPath)} at offset ${offset}${summary ? `; suppressed ${summary}` : ''}`)
    pw.catchupUntilOffset = null
    pw.catchupSuppressed = {}
  }

  // The ack is the walk's pacing signal: the child sends one job-batch and
  // waits, so holding the ack holds the walk. Never ack ok:false for
  // backpressure -- a negative ack fails the job and burns one of its three
  // attempts; a delayed ok:true ack just slows it down.
  async function waitForOutboxCapacity(jobId) {
    if (typeof getOutboxDepth !== 'function') return
    let depth
    try {
      depth = getOutboxDepth()
    } catch {
      return
    }
    if (!(depth >= outboxBackpressurePauseAt)) return
    log.warn(`pausing ${jobId} backfill: daemon broker buffer depth ${depth} >= ${outboxBackpressurePauseAt}; walk resumes below ${outboxBackpressureResumeAt} (control rows jump the queue meanwhile)`)
    for (;;) {
      await backpressureSleep(backpressurePollMs)
      if (_shuttingDown) return
      try {
        depth = getOutboxDepth()
      } catch {
        return
      }
      if (depth <= outboxBackpressureResumeAt) break
    }
    log.info(`resuming ${jobId} backfill: daemon broker buffer depth ${depth} <= ${outboxBackpressureResumeAt}`)
  }

  async function handleJsonlBackfillBatch(msg) {
    let delivered = true
    for (const activity of msg.activities || []) {
      if (!activity?.agentId || !Array.isArray(activity.events)) continue
      if (bufferHistoricalActivity(activity.agentId, activity.events) === false) delivered = false
    }
    if (msg.entries?.length) {
      try {
        await sendMsgWithReply({ type: 'jsonl-index', entries: msg.entries })
      } catch (e) {
        log.warn(`JSONL backfill batch delivery failed for ${msg.jobId}: ${e?.message || e}`)
        delivered = false
      }
    }
    // Only batches carrying activities fill the durable outbox (search entries
    // go by direct request/response), so only they wait for capacity.
    if ((msg.activities?.length || 0) > 0) {
      await waitForOutboxCapacity(msg.jobId)
    }
    if (delivered && msg.museHistoryFile?.path) {
      museHistory[msg.museHistoryFile.path] = msg.museHistoryFile.progress
      scheduleMuseHistorySave()
    }
    try {
      sendJsonlIngesterMessage({ type: 'job-ack', jobId: msg.jobId, seq: msg.seq, ok: delivered })
    } catch (e) {
      log.warn(`JSONL backfill job ack failed for ${msg.jobId}: ${e?.message || e}`)
      delivered = false
    }
    if (!delivered) {
      refreshIngestionCaughtUp()
    }
  }

  function handleJsonlBackfillSessionComplete(msg) {
    if (!msg.sessionId) return
    const job = msg.jobId ? searchBackfillJobs.get(msg.jobId) : null
    cursors[msg.sessionId] = markSearchBackfilled(cursors[msg.sessionId], job?.harnessKind)
    scheduleCursorSave()
    refreshIngestionCaughtUp()
  }

  function handleJsonlBackfillJobDone(msg) {
    const job = searchBackfillJobs.get(msg.jobId)
    if (msg.type === 'job-complete') {
      searchBackfillJobs.delete(msg.jobId)
      if (job?.sessionId) searchBackfillPendingBySession.delete(job.sessionId)
      for (const identity of msg.result?.identities || []) recordSessionIdentity(identity)
      if (job?.sessionId) {
        cursors[job.sessionId] = markSearchBackfilled(cursors[job.sessionId], job.harnessKind)
        scheduleCursorSave()
      }
      if (job?.jobKind === 'muse-history') {
        const c = msg.result || {}
        // Files gone since an earlier walk have nothing left to resume.
        for (const jsonlPath of Object.keys(museHistory)) {
          if (!fs.existsSync(jsonlPath)) delete museHistory[jsonlPath]
        }
        saveMuseHistory()
        log.info(`Muse history backfill: walked=${c.sessionsWalked || 0} unchanged=${c.unchanged || 0} ingested=${c.ingested || 0} activity_events=${c.activityEvents || 0} skipped_subagent=${c.skippedSubagent || 0} skipped_probe=${c.skippedProbe || 0} skipped_no_prompt=${c.skippedNoPrompt || 0} skipped_agent_launch_without_identity=${c.skippedAgentLaunchWithoutIdentity || 0}`)
      } else {
        log.info(`JSONL ${job?.kind || 'backfill'} job complete: ${msg.jobId}`)
      }
    } else {
      log.warn(`JSONL ${job?.kind || 'backfill'} job failed: ${msg.jobId}: ${msg.error || 'unknown error'}`)
      if (job && (job.attempts || 0) < 3 && !_shuttingDown) {
        setTimeout(() => {
          if (searchBackfillJobs.has(msg.jobId)) {
            startJsonlBackfillJob(job)
          }
        }, 1000)
      } else {
        searchBackfillJobs.delete(msg.jobId)
        if (job?.sessionId) searchBackfillPendingBySession.delete(job.sessionId)
      }
    }
    refreshIngestionCaughtUp()
  }

  async function deliverNativeSubagentEvents(pw, agentId, outputs) {
    for (const { event: { peer, observedChild, ...fact } } of outputs) {
      let childId, parentId = agentId
      if (peer === 'parent' && pw.nativeSubagent) {
        childId = agentId
        parentId = pw.nativeSubagent.parentAgentId
      } else {
        for (const [file, descriptor] of nativeSubagentDescriptors) {
          if (!descriptor || (descriptor.harnessChildId !== peer &&
              !(descriptor.agentPath === peer && pw.sessionId.endsWith(descriptor.parentSessionId)))) continue
          const native = cursors[sessionIdForJsonlPath(file)]?.nativeSubagent
          if (native?.parent_agent_id === parentId) { childId = native.agent_id; break }
        }
        childId ||= pw.observedChildIds?.get(peer)
        if (!childId && observedChild && nowMs() - Date.parse(fact.timestamp) <= NATIVE_SUBAGENT_LIVE_WINDOW_MS) {
          // A successful native spawn can precede filesystem discovery.
          // Both observations use the same server mint operation.
          childId = await observeNativeSubagent(sendMsgWithReply, daemonKey, parentId,
            { harnessKind: pw.harnessKind, harnessChildId: peer })
          if (pw.stopped || pw.primaryAgentId !== agentId) return false
          pw.observedChildIds ??= new Map()
          pw.observedChildIds.set(peer, childId)
        }
      }
      if (childId && !sendMsg({ type: 'native-subagent-event', parent_agent_id: parentId, child_agent_id: childId,
        harness: pw.harnessKind, source_session_id: pw.sessionId, ...fact })) return false
    }
    return true
  }

  function processJsonlChildOutputs(pw, outputs) {
    const connected = isConnected()
    let delivered = true
    const nativeOutputs = []
    for (const output of outputs) {
      if (!pw.nativeSubagent && output.type === 'identity' && output.identity?.marker) {
        applyLoginMarkerOwnership(pw, output.identity.marker)
      }
      const agentId = pw.primaryAgentId
      if (!connected && output.type !== 'nativeSubagent') continue
      if (pw.ownershipState !== 'mine') continue
      if (!agentId) continue
      if (pw.catchupUntilOffset != null && shouldSuppressCatchupOutput(output)) {
        countCatchupSuppressed(pw, output)
        continue
      }
      if (output.type === 'activity') {
        const activity = output.events || []
        if (activity.length > 0) {
          log.info(`activity extracted for ${agentId}: ${activity.length} event(s) from ${path.basename(pw.jsonlPath)}`)
          if (bufferActivity(agentId, activity) === false) delivered = false
          // Observed production is the heartbeat: heads-down work with no chats still counts.
          // Best-effort: a missed beat must never fail the batch.
          sendMsg({ type: 'heartbeat', agent: agentId })
        }
      } else if (output.type === 'codexStatus' || output.type === 'claudeStatus' || output.type === 'museStatus') {
        // Turn/tool edges move the status machine only on the live tail.
        // Catchup replays old records; admitting them would rewrite today's
        // verdicts from yesterday's turns (record-ts staleness at admission
        // is the backstop, this skip is the gate).
        if (pw.catchupUntilOffset != null || !pw.statusLive || pw.nativeSubagent) continue
        const admit = typeof getAdmit === 'function' ? getAdmit() : null
        if (typeof admit !== 'function') continue
        const envelope = harnessFactsToEnvelope(output.facts, agentId)
        // `live`: past the catchup gate above, so this record was appended
        // after the reader caught up. Its age says how far behind the reader
        // is, not whether it is history.
        if (envelope && Number.isSafeInteger(output.recordKey)) admit({ ...envelope, live: true,
          transcriptBinding: `${pw.watchId}\0${pw.sessionId}`, recordKey: output.recordKey })
        else admit({ agentId, source: 'transcript', atMs: nowMs(), activity: 'unknown' })
      } else if (output.type === 'context') {
        if (!sendMsg({
          type: 'agent-context',
          agentId,
          contextPercent: output.contextPercent,
          inputTokens: output.inputTokens,
        })) delivered = false
      } else if (output.type === 'qualification') {
        processQualificationEvent(agentId, output.event)
      } else if (output.type === 'terminalChat') {
        if (!sendMsg({
          type: 'terminal-chat',
          agent_id: agentId,
          from: `fleet:${os.userInfo?.()?.username || 'user'}`,
          text: output.text,
          ts: output.ts,
          session_id: pw.sessionId,
        })) delivered = false
      } else if (output.type === 'searchIndex') {
        if (!sendMsg({ type: 'jsonl-index', entries: output.entries || [] })) delivered = false
      } else if (output.type === 'nativeSubagent') {
        nativeOutputs.push(output)
      } else if (output.type === 'nativeTask') {
        if (!sendMsg({
          type: 'native-task-event',
          agent_id: agentId,
          harness: pw.harnessKind,
          session_id: pw.sessionId,
          source_path: pw.jsonlPath,
          events: output.events || [],
        })) delivered = false
      } else if (!pw.nativeSubagent && output.type === 'identity') {
        recordSessionIdentity(tailLedgerSessionInput({
          sessionId: pw.sessionId,
          harnessKind: pw.harnessKind,
          jsonlPath: pw.jsonlPath,
          ownerFleetId: agentId,
          contentIdentity: output.identity,
        }))
      }
    }
    if (delivered && nativeOutputs.length) return deliverNativeSubagentEvents(pw, pw.primaryAgentId, nativeOutputs)
    return delivered
  }

  function retireJsonlTail(pw, reason, options = {}) {
    if (!pw) return
    if (options.healthKind) {
      sendActivityHealth(pw.primaryAgentId, jsonlRuntimeFailureActivityHealth(pw, options.healthKind, options.healthDetail))
    }
    if (pathWatchers.get(pw.jsonlPath) === pw) {
      pathWatchers.delete(pw.jsonlPath)
      for (const [aid, watchedPath] of agentPaths) {
        if (watchedPath === pw.jsonlPath) agentPaths.delete(aid)
      }
    }
    stopJsonlTail(pw, reason)
  }

  function stopJsonlTail(pw, reason = 'stop') {
    if (!pw || pw.stopped) return
    pw.stopped = true
    if (pw.idleTimer) clearTimeout(pw.idleTimer)
    pw.idleTimer = null
    childWatchers.delete(pw.watchId)
    try { sendJsonlIngesterMessage({ type: 'stop', watchId: pw.watchId, reason }) } catch (e) {
      log.warn(`JSONL ingester stop failed (${reason}): ${e?.message || e}`)
    }
    refreshIngestionCaughtUp()
  }

  function updateJsonlCursorFromTail(pw, offset) {
    if (offset >= pw.statusLiveOffset) pw.statusLive = true
    const entry = cursors[pw.sessionId] || (cursors[pw.sessionId] = {})
    if (entry.offset === offset && entry.inode) return
    try {
      const stat = fs.statSync(pw.jsonlPath)
      entry.inode = stat.ino
    } catch (e) {
      // Metadata is advisory; offset persistence is still needed if the file vanished mid-flush.
      log.warn(`could not stat tailed JSONL ${path.basename(pw.jsonlPath)}: ${e?.message || e}`)
    }
    entry.offset = offset
    pw.lastSavedOffset = offset
    pw.lastProgressAtMs = nowMs()
    scheduleCursorSave()
    refreshIngestionCaughtUp()
  }

  function scheduleJsonlTailIdle(pw) {
    if (!pw || pw.stopped) return
    if (pw.idleTimer) clearTimeout(pw.idleTimer)
    const quietForMs = Math.max(0, nowMs() - (pw.lastProgressAtMs || nowMs()))
    pw.idleTimer = setTimeout(() => maybeStopIdleJsonlTail(pw), Math.max(1, jsonlTailIdleMs - quietForMs))
    pw.idleTimer.unref?.()
  }

  function maybeStopIdleJsonlTail(pw) {
    pw.idleTimer = null
    if (!pw || pw.stopped || pathWatchers.get(pw.jsonlPath) !== pw) return
    const quietForMs = nowMs() - (pw.lastProgressAtMs || nowMs())
    if (quietForMs < jsonlTailIdleMs) {
      scheduleJsonlTailIdle(pw)
      return
    }
    if (pw.desiredLive) {
      scheduleJsonlTailIdle(pw)
      return
    }
    let before
    try { before = fs.statSync(pw.jsonlPath) } catch {
      retireJsonlTail(pw, `idle JSONL vanished: ${path.basename(pw.jsonlPath)}`)
      return
    }
    const cursor = cursors[pw.sessionId]
    if (!cursor || cursor.inode !== before.ino || cursor.offset < before.size) {
      scheduleJsonlTailIdle(pw)
      return
    }
    const generation = jsonlPathGenerations.get(pw.jsonlPath) || 0
    retireJsonlTail(pw, `quiet for ${jsonlTailIdleMs}ms at EOF`)
    let after
    try { after = fs.statSync(pw.jsonlPath) } catch { return }
    if (after.ino !== cursor.inode || after.size > cursor.offset ||
        (jsonlPathGenerations.get(pw.jsonlPath) || 0) !== generation) {
      scheduleJsonlPathSync(pw.jsonlPath)
    }
  }

  function nativeSubagentRoutes(parentAgentId, childAgentIds = []) {
    return nativeSubagentRoutesFromWatchers(pathWatchers.values(), parentAgentId, childAgentIds)
  }

  async function observeAgyChild(parentId, convId, childName, dbPath, historical, timestamp) {
    const key = `agy:${convId}`
    const cached = cursors[key]?.nativeSubagent
    if (cached) return cached.parent_agent_id === parentId ? cached.agent_id : null
    if (historical && nowMs() - Date.parse(timestamp) > NATIVE_SUBAGENT_LIVE_WINDOW_MS) {
      const stats = await Promise.all([dbPath, dbPath + '-wal'].map(file => fs.promises.stat(file).catch(() => null)))
      if (!stats.some(stat => stat && nowMs() - stat.mtimeMs <= NATIVE_SUBAGENT_LIVE_WINDOW_MS)) return null
    }
    const id = await observeNativeSubagent(sendMsgWithReply, daemonKey, parentId,
      { harnessKind: 'agy', harnessChildId: convId, childName })
    cursors[key] = { nativeSubagent: { parent_agent_id: parentId, agent_id: id } }
    scheduleCursorSave()
    return id
  }

  function nativeSubagentCwd(agentId) {
    // Use the daemon's observed session header and acknowledged provenance,
    // never fields supplied by an activity or artifact RPC. Keep this lookup
    // independent of live tails: an upload can arrive after a child goes idle.
    if (!reportedNativeSubagents.has(agentId)) return null
    for (const [jsonlPath, descriptor] of nativeSubagentDescriptors) {
      if (!descriptor) continue
      const native = cursors[sessionIdForJsonlPath(jsonlPath)]?.nativeSubagent
      if (native?.agent_id !== agentId || !native.parent_agent_id) continue
      if (descriptor.cwd != null) {
        return typeof descriptor.cwd === 'string' && path.isAbsolute(descriptor.cwd) ? descriptor.cwd : null
      }
      // Codex native children share their parent's workspace. Claude children
      // can have isolated worktrees; without their session cwd, do not guess.
      if (descriptor.harnessKind === 'codex') {
        const cwd = permissionLedger?.get(native.parent_agent_id)?.cwd
        return typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : null
      }
    }
    return null
  }

  function nativeSubagentRouteForToolUse(parentAgentId, toolUseId) {
    return nativeSubagentRouteForToolUseFromWatchers(pathWatchers.values(), parentAgentId, toolUseId)
  }

  function processQualificationEvent(agentId, ev) {
    if (!ev.blocks) return
    for (const block of ev.blocks) {
      if (block.type !== 'tool_use') continue
      const input = block.input || {}
      const filePath = input.file_path || input.path || ''
      if ((block.name === 'Edit' || block.name === 'Write' || block.name === 'MultiEdit') && filePath) {
        recordEdit(agentId, filePath, input.edit_operation || null, ev.cwd)
      } else if (block.name === 'Bash') {
        recordCommand(agentId, input.command, input.workdir ?? ev.cwd)
      }
    }
  }

  function startJsonlBackfillJob(job) {
    startJsonlIngester()
    const nextJob = { ...job, attempts: (job.attempts || 0) + 1 }
    searchBackfillJobs.set(nextJob.jobId, nextJob)
    // The progress as it stands now, so a retried walk resumes too.
    sendJsonlIngesterMessage({ type: 'job', ...nextJob, ...(nextJob.jobKind === 'muse-history' ? { progress: museHistory } : {}) })
    refreshIngestionCaughtUp()
  }

  // One-time backfill of a JSONL's full content to the search index.
  // Called when the daemon first starts watching a new session. The child does the
  // file IO/parsing; main only delivers batches and marks searchBackfilled after
  // the child reports completion.
  function markSearchBackfilled(entry = {}, harnessKind = null) {
    return {
      ...(entry || {}),
      searchBackfilled: true,
      ...(harnessKind === 'codex' ? { searchBackfillVersion: CODEX_SEARCH_BACKFILL_VERSION } : {}),
    }
  }

  function searchBackfillCurrent(entry = {}, harnessKind = null) {
    if (!entry?.searchBackfilled) return false
    if (harnessKind === 'codex') return entry.searchBackfillVersion === CODEX_SEARCH_BACKFILL_VERSION
    return true
  }

  function backfillSearchEntries(agentId, jsonlPath, sessionId, harnessKind = null) {
    if (searchBackfillCurrent(cursors[sessionId], harnessKind)) return
    if (searchBackfillPendingBySession.has(sessionId)) return
    searchBackfillPendingBySession.add(sessionId)
    const jobId = `search:${sessionId}:${Date.now()}:${Math.random().toString(36).slice(2)}`
    startJsonlBackfillJob({
      jobId,
      kind: 'search',
      jobKind: 'search',
      agentId,
      jsonlPath,
      sessionId,
      harnessKind,
    })
  }

  function startMuseHistoricalBackfill() {
    const jobId = 'muse-history:v1'
    if (!harnessAdapters.muse || searchBackfillJobs.has(jobId)) return false
    if (!transcriptPathAllowed(museSessionsRoot) || !transcriptPathAllowed(museSessionIndexPath)) return false
    startJsonlBackfillJob({
      jobId,
      kind: 'muse-history',
      jobKind: 'muse-history',
      sessionsRoot: museSessionsRoot,
      sessionIndexPath: museSessionIndexPath,
    })
    return true
  }

  function syncIfRosterChanged({ agents, signature, reason, onChanged }) {
    const nextSignature = sessionWatcherRosterSignature(agents)
    if (nextSignature === signature) return signature
    log.info(`session watcher roster changed (${reason}); syncing live session tails`)
    onChanged?.()
    void syncSessionWatchers(agents).catch(e => log.error(`syncSessionWatchers failed: ${e.stack || e.message}`))
    return nextSignature
  }

  function hasWatcherForAgent(agent, matchedKind) {
    const watchedPath = agentPaths.get(agent.id)
    const watcher = watchedPath ? pathWatchers.get(watchedPath) : null
    return !!watchedPath && !!watcher && (!matchedKind || watcher.harnessKind === matchedKind)
  }

  function inspectIdleEvidence(agentId) {
    const hold = reason => ({ held: true, reason })
    if (!isConnected() || !isServerReady() || !_jsonlIngester || _jsonlIngester.connected === false || _jsonlIngester.killed) {
      return hold('transcript-transport-unavailable')
    }
    const watchedPath = agentPaths.get(agentId)
    const pw = watchedPath ? pathWatchers.get(watchedPath) : null
    if (!pw || pw.stopped || pw.primaryAgentId !== agentId || pw.ownershipState !== 'mine'
      || pw.nativeSubagent || !pw.desiredLive || !pw.statusHealthy) return hold('transcript-binding-unavailable')
    if (!pw.statusLive || pw.catchupUntilOffset != null || pw.pendingDeliveries > 0
      || pw.pendingFlushOffset != null || !pw.lastDeliveryOk) return hold('transcript-not-caught-up')
    try {
      const stat = fs.statSync(pw.jsonlPath)
      const cursor = cursors[pw.sessionId]
      if (!stat.isFile() || stat.size === 0 || !pw.statusFileIdentity
        || pw.statusFileIdentity.dev !== stat.dev || pw.statusFileIdentity.ino !== stat.ino
        || !cursor?.inode || cursor.inode !== stat.ino
        || (cursor.offset ?? pw.lastSavedOffset) !== stat.size) return hold('transcript-not-caught-up')
      const file = fs.openSync(pw.jsonlPath, 'r')
      try {
        const last = Buffer.alloc(1)
        if (fs.readSync(file, last, 0, 1, stat.size - 1) !== 1 || last[0] !== 10) return hold('transcript-record-incomplete')
      } finally { fs.closeSync(file) }
    } catch { return hold('transcript-unreadable') }
    // The worker uses the same stateful extractors for the skipped prefix and
    // live records. Its snapshot is usable only at the exact acknowledged
    // EOF checked above; a newer byte invalidates it before any idle decision.
    const snapshot = pw.statusSnapshot
    const completedTurnNow = snapshot?.offset === (cursors[pw.sessionId]?.offset ?? pw.lastSavedOffset)
      && snapshot?.completed === true
    return { held: false, binding: `${pw.watchId}\0${pw.sessionId}`, completedTurnNow,
      completedAtMs: completedTurnNow ? snapshot.completedAtMs : null }
  }

  // The work a Claude session is waiting on (harness-background-work.mjs),
  // read from the transcript this ingestor is bound to for the agent. Asked
  // only when a hibernate is about to be confirmed, not on every scan.
  function inspectBackgroundWork(agentId, nowMs = Date.now()) {
    const watchedPath = agentPaths.get(agentId)
    const pw = watchedPath ? pathWatchers.get(watchedPath) : null
    if (!pw || pw.primaryAgentId !== agentId || !pw.jsonlPath) return null
    try {
      return pendingHarnessWork(readTranscriptWindow(fs, pw.jsonlPath, nowMs), nowMs)
    } catch (error) {
      return { unreadable: error.message }
    }
  }

  function teardown() {
    watcherGeneration++
    // An invalidated scan may not have attached its newly discovered files.
    // The next connected sweep must discover those files again.
    _forceJsonlDiscovery = true
    for (const [, pw] of pathWatchers) stopJsonlTail(pw, 'daemon watcher teardown')
    pathWatchers.clear()
    childWatchers.clear()
    agentPaths.clear()
    for (const [, watcher] of jsonlRootWatchers) {
      try {
        const closed = watcher.close()
        Promise.resolve(closed).catch(e => {
          log.warn(`recursive root teardown close failed: ${e?.message || e}`)
        })
      } catch (e) {
        // Root watcher shutdown is cleanup-only; keep closing remaining watchers.
        log.warn(`recursive root teardown close threw: ${e?.message || e}`)
      }
    }
    jsonlRootWatchers.clear()
  }

  function shutdown() {
    _shuttingDown = true
    saveCursors()
    if (_museHistorySaveTimer) {
      clearTimeout(_museHistorySaveTimer)
      _museHistorySaveTimer = null
      saveMuseHistory()
    }
    teardown()
    try { _jsonlIngester?.send?.({ type: 'shutdown' }) } catch {
      // IPC may already be closed during shutdown; killing below is the fallback.
    }
    try { _jsonlIngester?.kill() } catch {
      // Shutdown must keep progressing even if the helper has already exited.
    }
  }

  async function reconcileDesiredTails() {
    if (_shuttingDown || !isServerReady()) return
    await syncSessionWatchers({ agentList: getAgents() || [], desiredLiveOnly: true })
  }

  return {
    transcriptPathAllowed,
    sync: syncSessionWatchers,
    reconcileDesiredTails,
    startMuseHistoricalBackfill,
    syncIdentityNames: syncSessionIdentityNamesFromAgents,
    syncIfRosterChanged,
    rosterSignature: sessionWatcherRosterSignature,
    scheduleJsonlDirSync,
    resumeAfterServerReady: resumeJsonlIngesterAfterServerReady,
    retryPendingNativeSubagents,
    nativeSubagentRoutes,
    observeAgyChild,
    nativeSubagentCwd,
    nativeSubagentRouteForToolUse,
    resolveEditor,
    settleEditors,
    resolveCommittedEditor,
    settleCommittedEdits,
    recordEdit,
    recordCommand,
    hasWatcherForAgent,
    inspectIdleEvidence,
    inspectBackgroundWork,
    teardown,
    shutdown,
    saveCursors,
  }
}

// Whether a settle committed a recorded operation's content at `absPath`, and
// how strongly: 'content' when the committed text carries what the record
// added, 'file' when the record can only be matched by the file's name, false
// when the settle did not commit it. `content` is the committed text, null
// when the settle deletes the file, and undefined when nobody read it (then
// the record matches by file, as before).
//
// The hashes are `textChange`'s (agent-runtime/edit-operation.mjs): a change
// landed when the committed file IS its after-text (a Write), or when every
// non-blank line it added is a line of the committed file. A change that added
// nothing (a pure deletion) cannot be told apart by content and matches by
// file. An operation with several changes for the file landed when any one of
// them did. A record with no hashes matches by file.
//
// A change whose added lines are all structural boilerplate also matches only
// by file: `\end{itemize}` is in nearly every LaTeX settle, so its presence
// says nothing about whose edit this is. Boilerplate is exactly, on a line's
// trimmed text: blank, a lone `{` or `}`, and `\begin{...}` or `\end{...}`
// with nothing else on the line. The hashes are of untrimmed lines, so the
// test reads the committed line that carries each added hash.
const BOILERPLATE_LINE = /^(?:|\{|\}|\\(?:begin|end)\{[^{}]*\})$/
function committedChange(operation, absPath, content) {
  if (content === undefined) return 'file'
  const changes = Array.isArray(operation?.changes) ? operation.changes : []
  if (!changes.length) return 'file'
  const relevant = changes.length === 1 ? changes : changes.filter(change => typeof change?.path === 'string'
    && (change.path === absPath || absPath.endsWith('/' + change.path.replace(/^\.\//, ''))))
  if (!relevant.length) return 'file'
  const sha = value => createHash('sha256').update(String(value ?? '')).digest('hex')
  let lines = null
  let best = false
  for (const change of relevant) {
    const added = Array.isArray(change.added_line_sha256) ? change.added_line_sha256 : []
    if (content === null) {
      if (!added.length) best = 'file'
      continue
    }
    if (change.after_sha256 && sha(content) === change.after_sha256) return 'content'
    if (!added.length) { best = 'file'; continue }
    if (!lines) {
      lines = new Map()
      for (const line of content.split('\n')) if (line.trim()) lines.set(sha(line), line)
    }
    if (!added.every(hash => lines.has(hash))) continue
    if (added.some(hash => !BOILERPLATE_LINE.test(lines.get(hash).trim()))) return 'content'
    best = 'file'
  }
  return best
}

export function sessionIdForJsonlPath(jsonlPath, agent = null, harnessKind = null) {
  if (agent?.session_id) return agent.session_id
  if (harnessKind === 'muse') return path.basename(path.dirname(jsonlPath))
  return path.basename(jsonlPath, '.jsonl')
}
