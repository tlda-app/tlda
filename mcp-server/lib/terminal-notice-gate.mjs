// Coalescing and post-inbox() watermark gate for `📬 Check your inbox()` notices.
//
// Two defects produced extra empty turns on terminal harnesses (measured most
// acutely on `agy`, where mid-turn bracketed pastes queue as separate user
// turns and run back-to-back after the active turn or compaction finishes):
//   (a) Multiple messages arriving while an agent is mid-turn or compacting
//       each typed and submitted a separate `📬 Check your inbox()` into the
//       pane's input queue before `inbox()` had a chance to run once.
//   (b) Broker notifications arriving or replaying after `inbox()` already
//       acknowledged those events typed another `📬 Check your inbox()` for
//       mail the agent had already read.
//
// Invariants:
//   - Only `Check your inbox()` doorbell notices participate; other channel or
//     directive text passes straight through.
//   - At most one unconsumed `Check your inbox()` notice is queued into a busy
//     or compacting terminal pane per `inbox()` cycle. If the pane returns to a
//     genuinely idle empty prompt without `inbox()` having run (for example if
//     compaction dropped a queued input) and unread mail remains, one recovery
//     notice is permitted.
//   - Any notice whose `eventIds` have all been acknowledged by `inbox()` (or
//     fall at or below a non-truncated, non-`recent` `inbox()` watermark), or
//     whose unread-backed mail has already drained on the server after an
//     `inbox()` read, is suppressed and acknowledged on the broker without
//     typing into the terminal. Zero-unread wiretaps carry fresh unacked
//     `eventIds` with `unread: 0` and are never suppressed by `unread === 0`.

import fs from 'node:fs'
import path from 'node:path'
import {
  classifyPane,
  dialogAwaitingKeypress,
  paneAllowsCompletedTurn,
} from '../../agent-runtime/status-classifier.mjs'
import { paneInputLockDir } from '../../shared/pane-input-lock.mjs'

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g
const INBOX_NOTICE_RE = /\bCheck your inbox\s*\(\s*\)/i
const AGY_CHROME_RE = /^\? for shortcuts\b|esc to cancel|▸ Thought|^\s*●\s+\S/m
const AGY_COMPACTING_TAIL_RE = /\b(?:Compacting|Summarizing)\b/i
const CODEX_QUEUE_FOOTER_RE = /\btab to queue message\s+\d+% context left\b/
const STATE_STALE_MS = 12 * 60 * 60 * 1000

export const DEFAULT_BURST_COALESCE_MS = 2_500
export const DEFAULT_MAX_ACKED_EVENT_IDS = 1024
// Doorbells typed into a pane, kept after inbox() reads them so a doorbell
// that comes back into the composer can be recognised as ours.
const MAX_TYPED_NOTICES = 8

export function isInboxNoticeText(text) {
  return typeof text === 'string' && INBOX_NOTICE_RE.test(text)
}

export function isOrdinaryAgyMail({ harness, fromBroker, priority, unread, text }) {
  return harness === 'agy' && fromBroker && priority !== 'urgent'
    && (unread == null || Number(unread) > 0) && isInboxNoticeText(text)
}

function lastLines(text, count) {
  return String(text || '').split('\n').slice(-count).join('\n')
}

function normalizeEventIds(eventIds) {
  if (!Array.isArray(eventIds)) return []
  const out = []
  for (const raw of eventIds) {
    if (raw == null || raw === '') continue
    const asNum = Number(raw)
    if (Number.isInteger(asNum) && asNum > 0) out.push(String(asNum))
    else if (typeof raw === 'string' && raw.trim()) out.push(raw.trim())
  }
  return [...new Set(out)]
}

function atOrBelowWatermark(id, watermark) {
  const n = Number(id)
  return Number.isInteger(n) && n > 0 && n <= watermark
}

// A native child or a replacement seat can read a different inbox on the same pane.
const publicationPrefix = agentId => JSON.stringify(agentId) + '/'
const publicationKey = (agentId, publication) => agentId && publication ? publicationPrefix(agentId) + publication : null

function readSuppression(state, ids, publishedAtMs, publication) {
  if (ids.length) {
    const acked = new Set(state.ackedEventIds)
    if (ids.every(id => acked.has(id))) return 'events-already-acked'
    if (ids.every(id => atOrBelowWatermark(id, state.watermarkEventId))) return 'below-inbox-watermark'
    if (ids.every(id => acked.has(id) || atOrBelowWatermark(id, state.watermarkEventId))) return 'events-already-read'
  } else if (publication && state.drainedPublications.includes(publication)) {
    return 'publication-already-drained'
  } else if (Number.isFinite(publishedAtMs) && state.lastInboxReadAtMs > 0 && publishedAtMs <= state.lastInboxReadAtMs) {
    return 'older-than-last-inbox-read'
  }
  return null
}

/**
 * True when a terminal pane is mid-turn, compacting, showing an approval/dialog
 * prompt, or (on measured Agy/Codex TUI chrome) not sitting at an idle empty
 * composer. Bare shell prompts in unit-test panes (`> ` or `› ` with idle
 * Codex footer) have no busy chrome and correctly classify as not busy.
 */
export function isPaneBusyForInboxCoalesce(harness, rawPane) {
  if (rawPane == null) return false
  const text = String(rawPane)
  if (!text.trim()) return false
  if (dialogAwaitingKeypress(text)) return true

  const classified = classifyPane(harness, text)
  if (classified.thinking || classified.compacting || classified.approval) return true

  const clean = text.replace(ANSI_RE, '')
  if (harness === 'agy') {
    const tail = lastLines(clean, 12)
    if (AGY_COMPACTING_TAIL_RE.test(tail)) return true
    if (AGY_CHROME_RE.test(clean) && !paneAllowsCompletedTurn('agy', text)) return true
    return false
  }

  if (harness === 'codex') {
    const tail = lastLines(clean, 40)
    // classifyPane already recognizes the live spinner/interrupt affordance.
    // Bare words such as "working" also occur in completed assistant replies;
    // treating them as busy can suppress all later inbox notices indefinitely.
    if (CODEX_QUEUE_FOOTER_RE.test(tail)) return true
    return false
  }

  if (harness === 'muse' || harness === 'claude') {
    if (AGY_COMPACTING_TAIL_RE.test(lastLines(clean, 15))) return true
  }

  return false
}

function emptyGateEntry() {
  return {
    inboxReadSeq: 0,
    lastInboxReadAtMs: 0,
    watermarkEventId: 0,
    ackedEventIds: [],
    observedPublications: [],
    drainedPublications: [],
    unconsumedNotice: null,
    lastDrainedReadAtMs: 0,
    typedNotices: [],
    updatedAtMs: 0,
  }
}

const typedNoticeKey = notice => `${notice.session}\0${notice.submittedAtMs}\0${notice.text}`

function sanitizeTypedNotices(values) {
  if (!Array.isArray(values)) return []
  return values
    .filter(n => n && typeof n === 'object' && typeof n.text === 'string' && n.text && Number.isFinite(n.submittedAtMs))
    .map(n => ({
      session: typeof n.session === 'string' ? n.session : '',
      text: n.text,
      eventIds: normalizeEventIds(n.eventIds),
      submittedAtMs: Number(n.submittedAtMs),
    }))
    .slice(-MAX_TYPED_NOTICES)
}

function mergeTypedNotices(left, right) {
  const byKey = new Map([...left, ...right].map(n => [typedNoticeKey(n), n]))
  return [...byKey.values()].sort((x, y) => x.submittedAtMs - y.submittedAtMs).slice(-MAX_TYPED_NOTICES)
}

function sanitizeGateEntry(raw, maxAckedEventIds) {
  if (!raw || typeof raw !== 'object') return emptyGateEntry()
  const strings = values => Array.isArray(values)
    ? values.filter(x => typeof x === 'string' && x).slice(-maxAckedEventIds) : []
  const unconsumed = raw.unconsumedNotice && typeof raw.unconsumedNotice === 'object'
    && Number.isFinite(raw.unconsumedNotice.submittedAtMs)
    && Number.isInteger(raw.unconsumedNotice.readSeqAtSubmit)
    ? {
        session: typeof raw.unconsumedNotice.session === 'string' ? raw.unconsumedNotice.session : '',
        submittedAtMs: Number(raw.unconsumedNotice.submittedAtMs),
        readSeqAtSubmit: Number(raw.unconsumedNotice.readSeqAtSubmit),
        text: typeof raw.unconsumedNotice.text === 'string' ? raw.unconsumedNotice.text : '',
        eventIds: normalizeEventIds(raw.unconsumedNotice.eventIds),
        publication: typeof raw.unconsumedNotice.publication === 'string' ? raw.unconsumedNotice.publication : null,
      }
    : null
  return {
    inboxReadSeq: Number.isInteger(raw.inboxReadSeq) && raw.inboxReadSeq >= 0 ? raw.inboxReadSeq : 0,
    lastInboxReadAtMs: Number.isFinite(raw.lastInboxReadAtMs) && raw.lastInboxReadAtMs >= 0 ? Number(raw.lastInboxReadAtMs) : 0,
    watermarkEventId: Number.isInteger(raw.watermarkEventId) && raw.watermarkEventId >= 0 ? raw.watermarkEventId : 0,
    ackedEventIds: strings(raw.ackedEventIds),
    observedPublications: strings(raw.observedPublications),
    drainedPublications: strings(raw.drainedPublications),
    unconsumedNotice: unconsumed,
    lastDrainedReadAtMs: Number.isFinite(raw.lastDrainedReadAtMs) && raw.lastDrainedReadAtMs >= 0 ? Number(raw.lastDrainedReadAtMs) : 0,
    typedNotices: sanitizeTypedNotices(raw.typedNotices),
    updatedAtMs: Number.isFinite(raw.updatedAtMs) ? Number(raw.updatedAtMs) : 0,
  }
}

function mergeGateEntries(a, b, maxAckedEventIds) {
  if (!a) return sanitizeGateEntry(b, maxAckedEventIds)
  if (!b) return sanitizeGateEntry(a, maxAckedEventIds)
  const inboxReadSeq = Math.max(a.inboxReadSeq, b.inboxReadSeq)
  const lastInboxReadAtMs = Math.max(a.lastInboxReadAtMs, b.lastInboxReadAtMs)
  const watermarkEventId = Math.max(a.watermarkEventId, b.watermarkEventId)
  const mergeIds = (left, right) => [...new Set([...left, ...right])].slice(-maxAckedEventIds)

  const candidates = [a.unconsumedNotice, b.unconsumedNotice]
    .filter(u => u && u.readSeqAtSubmit === inboxReadSeq)
    .sort((x, y) => y.submittedAtMs - x.submittedAtMs)
  return {
    inboxReadSeq,
    lastInboxReadAtMs,
    watermarkEventId,
    ackedEventIds: mergeIds(a.ackedEventIds, b.ackedEventIds),
    observedPublications: mergeIds(a.observedPublications, b.observedPublications),
    drainedPublications: mergeIds(a.drainedPublications, b.drainedPublications),
    unconsumedNotice: candidates[0] || null,
    lastDrainedReadAtMs: Math.max(a.lastDrainedReadAtMs || 0, b.lastDrainedReadAtMs || 0),
    typedNotices: mergeTypedNotices(a.typedNotices || [], b.typedNotices || []),
    updatedAtMs: Math.max(a.updatedAtMs || 0, b.updatedAtMs || 0),
  }
}

export function noticeGateStateFileFor(key, dir = paneInputLockDir()) {
  if (!dir || !key) return null
  return path.join(dir, `${encodeURIComponent(String(key))}.notice-gate.json`)
}

export function createTerminalNoticeGate({
  stateDir = undefined,
  now = Date.now,
  burstCoalesceMs = DEFAULT_BURST_COALESCE_MS,
  maxAckedEventIds = DEFAULT_MAX_ACKED_EVENT_IDS,
} = {}) {
  const entries = new Map()

  const resolveStateDir = () => (stateDir === undefined ? paneInputLockDir() : stateDir)

  // Key by session when available so multiple sidecars attached to one tmux
  // pane share state; also cross-link agentId so `inbox()` (which may or may
  // not carry FLEET_TMUX_SESSION in tests) updates the same logical state.
  const keysFor = ({ agentId, session }) => {
    const out = []
    if (session) out.push(`session:${session}`)
    if (agentId) out.push(`agent:${agentId}`)
    if (!out.length) out.push('default')
    return out
  }

  function readDiskEntry(key, currentMs) {
    const dir = resolveStateDir()
    if (!dir) return null
    const file = noticeGateStateFileFor(key, dir)
    if (!file) return null
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      const entry = sanitizeGateEntry(parsed, maxAckedEventIds)
      if (entry.updatedAtMs > 0 && currentMs - entry.updatedAtMs > STATE_STALE_MS) return null
      return entry
    } catch {
      return null
    }
  }

  function writeDiskEntry(key, entry) {
    const dir = resolveStateDir()
    if (!dir) return
    const file = noticeGateStateFileFor(key, dir)
    if (!file) return
    try {
      fs.mkdirSync(dir, { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(entry))
      fs.renameSync(tmp, file)
    } catch {
      // Best-effort cross-sidecar sync; in-memory state remains authoritative
      // inside this MCP process.
    }
  }

  function loadState(scope) {
    const currentMs = now()
    const keys = keysFor(scope)
    let merged = emptyGateEntry()
    for (const key of keys) {
      merged = mergeGateEntries(merged, entries.get(key), maxAckedEventIds)
      if (key.startsWith('session:')) {
        merged = mergeGateEntries(merged, readDiskEntry(key, currentMs), maxAckedEventIds)
      }
    }
    return { keys, state: merged, currentMs }
  }

  function saveState(keys, state) {
    for (const key of keys) {
      entries.set(key, state)
      if (key.startsWith('session:')) writeDiskEntry(key, state)
    }
  }

  // Only ordinary, unread-backed AGY mail without event IDs enters this list.
  // JetStream keeps the same publication identity on redelivery and rebind.
  function observePublication(scope, publication) {
    const { keys, state, currentMs } = loadState(scope)
    const key = publicationKey(scope.agentId, publication)
    if (!key || state.observedPublications.includes(key)) return
    saveState(keys, { ...state, observedPublications: [...state.observedPublications, key].slice(-maxAckedEventIds), updatedAtMs: currentMs })
  }

  function noteInboxRead({ agentId = null, session = null, harness = null, eventIds = [], drainedAll = false, publicationsAtRead = [] } = {}) {
    const { keys, state, currentMs } = loadState({ agentId, session })
    const ids = normalizeEventIds(eventIds)
    const ackedSet = new Set(state.ackedEventIds)
    let maxNumericId = state.watermarkEventId
    for (const id of ids) {
      ackedSet.add(id)
      const n = Number(id)
      if (drainedAll && Number.isInteger(n) && n > maxNumericId) {
        maxNumericId = n
      }
    }
    const watermark = drainedAll ? maxNumericId : state.watermarkEventId
    const previous = state.unconsumedNotice
    // A partial (e.g. recent) inbox read establishes nothing about a source
    // it didn't return. Retain its existing submission evidence on this pane.
    const sameAgyPane = harness === 'agy' && previous?.session === session
    const stillSubmitted = sameAgyPane
      ? previous.eventIds.filter(id => !ackedSet.has(id) && !atOrBelowWatermark(id, watermark)) : []
    const keepPublication = sameAgyPane && previous.publication && !drainedAll
    const next = {
      inboxReadSeq: state.inboxReadSeq + 1,
      lastInboxReadAtMs: currentMs,
      watermarkEventId: watermark,
      ackedEventIds: [...ackedSet].slice(-maxAckedEventIds),
      observedPublications: state.observedPublications,
      drainedPublications: drainedAll && harness === 'agy'
        ? [...new Set([...state.drainedPublications, ...publicationsAtRead])].slice(-maxAckedEventIds)
        : state.drainedPublications,
      unconsumedNotice: stillSubmitted.length || keepPublication
        ? { ...previous, eventIds: stillSubmitted, readSeqAtSubmit: state.inboxReadSeq + 1 } : null,
      lastDrainedReadAtMs: drainedAll ? currentMs : state.lastDrainedReadAtMs,
      typedNotices: state.typedNotices,
      updatedAtMs: currentMs,
    }
    saveState(keys, next)
    return next
  }

  function noteNoticeSubmitted({ agentId = null, session = null, harness = null, text = '', eventIds = [], publication = null } = {}) {
    if (!isInboxNoticeText(text)) return null
    const { keys, state, currentMs } = loadState({ agentId, session })
    // Recovery may submit a second source before inbox() reads the first.
    // Keep both identities for this pane's unconsumed notice cycle.
    const previous = state.unconsumedNotice
    const priorIds = harness === 'agy' && previous?.session === session ? previous.eventIds : []
    const submittedIds = [...new Set([...(priorIds || []), ...normalizeEventIds(eventIds)])]
    const next = {
      ...state,
      unconsumedNotice: {
        session: String(session || ''),
        submittedAtMs: currentMs,
        readSeqAtSubmit: state.inboxReadSeq,
        text: String(text),
        eventIds: submittedIds,
        publication,
      },
      typedNotices: mergeTypedNotices(state.typedNotices, [{
        session: String(session || ''),
        text: String(text),
        eventIds: normalizeEventIds(eventIds),
        submittedAtMs: currentMs,
      }]),
      updatedAtMs: currentMs,
    }
    saveState(keys, next)
    return next
  }

  // The doorbell this pane's composer holds, when it is exactly one this gate
  // typed into that pane, and whether the mail behind it has been read.
  // `holds(text)` is the caller's reading of its composer. A doorbell is read
  // when inbox() acknowledged every event it carried, or a complete inbox()
  // read ran after it was typed: either way nothing it pointed at is unread.
  // Anything else in the composer -- a person's draft, or a doorbell with text
  // added -- matches no record and is not ours.
  function parkedDoorbell({ agentId = null, session = null, holds } = {}) {
    if (!session || typeof holds !== 'function') return null
    const { state } = loadState({ agentId, session })
    const matches = state.typedNotices.filter(n => n.session === String(session) && holds(n.text))
    if (!matches.length) return null
    const acked = new Set(state.ackedEventIds)
    const read = notice => state.lastDrainedReadAtMs >= notice.submittedAtMs
      || (notice.eventIds.length > 0 && notice.eventIds.every(id => acked.has(id) || atOrBelowWatermark(id, state.watermarkEventId)))
    const latest = matches.at(-1)
    return { text: latest.text, read: matches.every(read) }
  }

  async function evaluateNotice({
    agentId = null,
    session = null,
    harness = null,
    text = '',
    eventIds = undefined,
    unread = undefined,
    publishedAtMs = undefined,
    fromBroker = false,
    priority = undefined,
    publication = null,
    getPaneText = null,
    queryUnreadCount = null,
  } = {}) {
    if (!isInboxNoticeText(text)) {
      return { action: 'deliver', reason: 'not-inbox-notice' }
    }

    const { keys, state, currentMs } = loadState({ agentId, session })
    const ids = normalizeEventIds(eventIds)
    const ordinaryAgy = isOrdinaryAgyMail({ harness, fromBroker, priority, unread, text })
    // For an ordinary AGY offer without source IDs, a partial inbox read
    // after publication cannot tell us what was consumed.
    const alreadyRead = readSuppression(state, ids, ordinaryAgy ? undefined : publishedAtMs, ordinaryAgy ? publicationKey(agentId, publication) : null)
    if (alreadyRead) return { action: 'suppress', reason: alreadyRead }

    const checkServerDrained = async () => {
      if (state.lastInboxReadAtMs <= 0) return false
      if (!(Number(unread) > 0)) return false
      if (typeof queryUnreadCount !== 'function') return false
      try {
        const liveUnread = await queryUnreadCount()
        if (liveUnread === 0) {
          if (state.unconsumedNotice) {
            const latest = loadState({ agentId, session }).state
            if (latest.inboxReadSeq === state.inboxReadSeq && latest.unconsumedNotice?.submittedAtMs === state.unconsumedNotice.submittedAtMs) {
              saveState(keys, { ...latest, unconsumedNotice: null, updatedAtMs: now() })
            }
          }
          return true
        }
      } catch {
        // Transport failure fails open so real mail is not dropped silently.
      }
      return false
    }

    if (await checkServerDrained()) {
      return { action: 'suppress', reason: 'server-unread-zero' }
    }

    // (a) Busy-turn / compacting unconsumed-notice coalescing for terminal harnesses.
    // `unconsumedNotice` belongs to the specific tmux pane (`session`) into which
    // it was submitted, so a new tmux session after hibernate/wake or in a fresh
    // test fixture never inherits an earlier pane's queued-input latch.
    const unconsumed = state.unconsumedNotice
    const currentSession = String(session || '')
    const terminalHarness = harness === 'agy' || harness === 'codex' || harness === 'goose'
    if (
      terminalHarness
      && unconsumed
      && unconsumed.session === currentSession
      && unconsumed.readSeqAtSubmit === state.inboxReadSeq
    ) {
      if (ordinaryAgy && !ids.length && publication && publication === unconsumed.publication) {
        return { action: 'suppress', reason: 'publication-already-submitted' }
      }
      if (ordinaryAgy && ids.length) {
        const covered = new Set([...unconsumed.eventIds, ...state.ackedEventIds])
        if (ids.every(id => covered.has(id) || atOrBelowWatermark(id, state.watermarkEventId))) {
          return { action: 'suppress', reason: 'events-already-submitted' }
        }
      }
      // These chat events still need a notice. The existing durable offers
      // them again until inbox() reads them or the composer becomes ready.
      const busyAction = ordinaryAgy ? 'hold' : 'coalesce'
      if (fromBroker && burstCoalesceMs > 0 && currentMs - unconsumed.submittedAtMs < burstCoalesceMs) {
        return { action: busyAction, reason: 'burst-unconsumed-notice' }
      }
      if (typeof getPaneText === 'function') {
        let paneText = null
        try {
          paneText = await getPaneText()
        } catch {
          paneText = null
        }
        if (isPaneBusyForInboxCoalesce(harness, paneText)) {
          return { action: busyAction, reason: 'busy-pane-unconsumed-notice' }
        }
        if (ordinaryAgy && !paneAllowsCompletedTurn('agy', paneText || '')) {
          return { action: 'hold', reason: 'pane-not-ready' }
        }
      } else if (ordinaryAgy) {
        return { action: 'hold', reason: 'pane-not-ready' }
      }
      return { action: 'deliver', reason: 'idle-recovery-after-unconsumed' }
    }

    return { action: 'deliver', reason: 'fresh-notice' }
  }

  function reset() {
    const dir = resolveStateDir()
    if (dir) {
      for (const key of entries.keys()) {
        if (!key.startsWith('session:')) continue
        const file = noticeGateStateFileFor(key, dir)
        if (file) fs.rmSync(file, { force: true })
      }
    }
    entries.clear()
  }

  return {
    evaluateNotice,
    observePublication,
    publicationsBeforeRead(scope) {
      return loadState(scope).state.observedPublications.filter(key => key.startsWith(publicationPrefix(scope.agentId)))
    },
    readReason({ agentId, session, eventIds, publication }) {
      return readSuppression(loadState({ agentId, session }).state, normalizeEventIds(eventIds), undefined, publicationKey(agentId, publication))
    },
    noteInboxRead,
    noteNoticeSubmitted,
    parkedDoorbell,
    loadState: scope => loadState(scope).state,
    reset,
  }
}
