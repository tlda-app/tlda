// chat-freeze-probe — always-on, transition-only telemetry for the one failure
// this exists to catch: "the chat panel stopped showing new messages."
//
// WHY log.metric AND NOT log.debug. The default namespace threshold is `warn`
// (src/logger.ts:31) and `shouldLog` returns *before* enqueue (src/logger.ts:127),
// so a `log.debug` call writes nothing — no console, no POST, no file record —
// unless someone opens the tab with `?log=<ns>:debug`. That is why the 14
// existing `chat-scroll` debug sites in FleetChatShape.tsx produced no record of
// either freeze on 2026-07-25: they were never off, they were never on. The user
// will not be setting a URL param. `log.metric` (src/logger.ts:162) bypasses the
// gate and always reaches ~/.config/tlda/client.log, batched and queue-capped.
//
// WHY EVERY RECORD CARRIES lastEventId. The question is always "did the panel
// stop while the socket kept going?" Answering it from two series joined on
// timestamp is exactly how you get a plausible wrong answer. So the transport's
// high-water mark and the panel-local number ship in the SAME record and the
// divergence falls out by subtraction.
//
// WHY TRANSITIONS ONLY. These sit in a hot path — `chatMessages` recomputes on
// every event, `getLiveSnapshot` runs on every React render. Instrumentation
// that becomes its own performance complaint is a bad trade. Nothing here emits
// on a steady state; a healthy panel is silent.

import { log } from '../logger.ts'
import { readViewportScale } from '../index-viewport-scale.ts'

const NS = 'chat-freeze'

// A panel is "stalled" when its own last message id has not moved while events
// THAT MATCH ITS OWN FILTER kept arriving. The first version of this compared
// against the GLOBAL transport high-water mark, which made every quiet filter
// look broken: 25 global events pass in seconds on this fleet, so any panel that
// simply had nothing to show for 20s was reported stalled. All 122 records it
// produced on 2026-07-25 were false positives. The gap must be measured in the
// panel's own stream, and 2 is a real threshold there — a panel that missed two
// of its own messages is broken, not quiet.
const STALL_MATCH_GAP = 2
// Retained only for noteSnapshot, which legitimately asks "did the whole stream
// move while React got an identical array".
const STALL_EVENT_GAP = 25
// ...and only after this long, so a slow render or a paused React tick is not
// reported as a freeze.
const STALL_MIN_MS = 20_000
// Once stalled, re-report at most this often. The first record is the finding;
// the repeats only establish how long it lasted.
const STALL_REPEAT_MS = 60_000

// How much of a panel's height may be blank before it counts as not painted.
// A panel that follows the tail may hold a small gap below its content on
// purpose — ANCHORED_FOLLOW_GAP_MAX_FRACTION in FleetChatShape, a quarter of
// the panel — so that a shrink at the tail leaves a gap rather than snapping
// the list up under the reader. This sits just above that allowance: the
// deliberate gap stays silent, and anything larger is that bound being broken.
const BLANK_PAINT_FRACTION = 0.3

// How many events have matched each buffer's filter. Incremented by the fanout's
// MATCHING branch, so it counts exactly the messages this panel was supposed to
// receive — the denominator the stall check was missing.
/** @type {Map<string, number>} */
const _bufferMatches = new Map()

// A buffer accepts anything its DNF filter matches. The PANEL then drops types
// chatMessages never renders — terminal_user, terminal_assistant, compacting,
// amend — and drops rows with _timer set. So counting raw buffer matches
// overcounts: two accepted-but-unrenderable events look like two messages the
// panel failed to show, which is a matchGap of 2 and a false PANEL STALLED.
// That is what the small gaps (2, 5) on live are; the depth guard fixed the
// inflated ones, not these.
//
// Mirrors the type list in FleetChatShape's chatMessages memo. It cannot mirror
// `quietDmTraffic`, which is per-panel and suppresses activity at render — so an
// activity-heavy DM panel in quiet mode can still overcount. This narrows the
// class; it does not close it, and the metric should be read with that in mind.
const RENDERABLE_TYPES = new Set([
  'chat', 'delegate', 'task_done', 'activity', 'kill-session', 'interrupt',
  'terminal_attention', 'terminal_card', 'plan_approval', 'timer',
])

/** Would this event have survived the panel's own type filter? */
export function isRenderableInPanel(event) {
  if (!event || event._timer) return false
  return RENDERABLE_TYPES.has(event.type)
}

/** @param {string} bufferKey */
export function noteBufferMatch(bufferKey) {
  _bufferMatches.set(bufferKey, (_bufferMatches.get(bufferKey) || 0) + 1)
}

/** @param {string|null|undefined} bufferKey */
export function bufferMatchCount(bufferKey) {
  return bufferKey ? (_bufferMatches.get(bufferKey) || 0) : 0
}

/** @type {Map<string, {lastDbId: number|null, count: number, filterKey: string|null, eventIdAtLastChange: number, matchesAtLastChange: number, tAtLastChange: number, stalledReportedAt: number, stalled: boolean, blankPainted: boolean}>} */
const _panels = new Map()

function panelState(panelId) {
  let s = _panels.get(panelId)
  if (!s) {
    s = { lastDbId: null, count: -1, filterKey: null, eventIdAtLastChange: 0, matchesAtLastChange: 0, tAtLastChange: Date.now(), stalledReportedAt: 0, stalled: false, blankPainted: false }
    _panels.set(panelId, s)
  }
  return s
}

/**
 * SEAM 8 — what the panel is actually SHOWING, measured off the DOM.
 *
 * Every other seam in this file reads the model, and on 2026-10-03 that is
 * exactly how a whiteout went unseen for days. `notePanelTail`'s BLANK check
 * tests `messageCount === 0`; in that defect every row was present, in the
 * model and in the DOM, painted above the top of the panel by a scroll position
 * that had run past the end of the content. Item count said healthy and the
 * panel was white. A detector that cannot disagree with the model cannot catch
 * a bug in the thing that positions the model.
 *
 * So this one carries a measurement rather than a count: how much of the
 * panel's height has no row painted in it. Blank at the BOTTOM is the
 * signature, because the content sitting too high is what leaves it, and at a
 * full viewport of blank the panel is white.
 *
 * `itemCount` rides along so the record says which of the two failures it is:
 * zero items is nothing to show, items with blank is something to show that is
 * not on screen. They need different repairs and they look identical to a user.
 *
 * `contentHeight` is the guard, and it is not optional. A panel whose content
 * is SHORTER than itself is blank below that content and perfectly healthy —
 * a quiet filter, or the seconds after a reload while history arrives, which
 * measured 290px of blank in a 379px panel on 2026-10-03 with nothing wrong.
 * Only a panel that HAS enough content to fill itself and still is not filled
 * is showing the defect, so the check says nothing until there is.
 *
 * Transition-only, like everything else here: it emits when a panel crosses
 * into blank and when it comes back, never while it sits either way.
 *
 * @param {string} panelId
 * @param {{blankPx: number, viewportHeight: number, contentHeight: number, paintedRows: number, itemCount: number, modelTop: number, lastEventId: number, filterKey?: string}} s
 */
export function notePanelPaint(panelId, s) {
  const st = panelState(panelId)
  if (!(s.viewportHeight > 0)) return
  if (!(s.contentHeight >= s.viewportHeight)) {
    // Not enough content to fill the panel: there is no blank to judge. Clear
    // any standing report so a recovery is not swallowed by a quiet spell.
    st.blankPainted = false
    return
  }
  const share = s.blankPx / s.viewportHeight
  const blank = share >= BLANK_PAINT_FRACTION
  if (blank === st.blankPainted) return
  st.blankPainted = blank
  const detail = {
    panelId,
    blankPx: Math.round(s.blankPx),
    blankShare: Math.round(share * 100) / 100,
    viewportHeight: Math.round(s.viewportHeight),
    contentHeight: Math.round(s.contentHeight),
    paintedRows: s.paintedRows,
    itemCount: s.itemCount,
    modelTop: Math.round(s.modelTop),
    lastEventId: s.lastEventId,
    filterKey: s.filterKey ?? null,
    // Page zoom changes what is on screen without changing these heights.
    viewportScale: readViewportScale(globalThis.visualViewport),
  }
  if (blank) log.metric(NS, 'PANEL NOT PAINTED — the panel holds rows that are not on screen', detail)
  else log.metric(NS, 'panel repainted — content is back inside the panel', detail)
}

/**
 * SEAM 7 — what the panel believes its last message is, versus what the
 * transport has seen. Call once per `chatMessages` recompute.
 *
 * Emits on: the panel's tail advancing (cheap, one line per new message), the
 * panel going stalled, the panel recovering, and the panel going BLANK — its
 * rows collapsing to zero with the filter unchanged. Silent otherwise.
 *
 * The blank is the stall's mirror image. A stall is a tail that will not move;
 * a blank is a tail that moved backwards to nothing. The filter equality is
 * the whole verdict: a refilter legitimately empties the list (the server is
 * about to answer a different question), so only same-filter N→0 is anomalous.
 * `eventCount` (the memo's input length) rides along so the record says whether
 * the buffer was wiped (input 0 too) or the render dropped rows it held (input
 * nonzero, output zero) — the first question the blank asks.
 *
 * @param {string} panelId
 * @param {{messageCount: number, lastDbId: number|null, lastEventId: number, filterKey?: string, bufferKey?: string|null, eventCount?: number|null}} s
 */
export function notePanelTail(panelId, s) {
  const st = panelState(panelId)
  const now = Date.now()
  const moved = s.lastDbId !== st.lastDbId || s.messageCount !== st.count

  if (moved) {
    const wasStalled = st.stalled
    // Blank: had rows, now has none, same question. The count guard excludes
    // the initial mount (count starts at -1, so -1→0 is a baseline, not a
    // collapse); the filter guard excludes refilters, which empty legitimately.
    const blanked = st.count > 0 && s.messageCount === 0
      && st.filterKey != null && s.filterKey === st.filterKey
    const prevCount = st.count
    st.lastDbId = s.lastDbId
    st.count = s.messageCount
    st.filterKey = s.filterKey ?? null
    st.eventIdAtLastChange = s.lastEventId
    st.matchesAtLastChange = bufferMatchCount(s.bufferKey)
    st.tAtLastChange = now
    st.stalled = false
    st.stalledReportedAt = 0
    if (blanked) {
      log.metric(NS, 'PANEL BLANKED — rows vanished with the filter unchanged', {
        panelId, prevCount,
        lastDbId: s.lastDbId,
        messageCount: s.messageCount,
        eventCount: s.eventCount ?? null,
        lastEventId: s.lastEventId, filterKey: s.filterKey, bufferKey: s.bufferKey,
      })
    } else if (wasStalled) {
      log.metric(NS, 'panel recovered — tail advanced again', {
        panelId, lastDbId: s.lastDbId, messageCount: s.messageCount,
        lastEventId: s.lastEventId, filterKey: s.filterKey, bufferKey: s.bufferKey,
      })
    }
    return
  }

  // Tail unchanged. Did events matching THIS PANEL'S filter arrive anyway?
  // A quiet filter contributes nothing here and stays silent by construction.
  const matchGap = bufferMatchCount(s.bufferKey) - st.matchesAtLastChange
  const eventGap = s.lastEventId - st.eventIdAtLastChange
  const stalledMs = now - st.tAtLastChange
  if (matchGap < STALL_MATCH_GAP || stalledMs < STALL_MIN_MS) return
  if (st.stalledReportedAt && now - st.stalledReportedAt < STALL_REPEAT_MS) return

  st.stalled = true
  st.stalledReportedAt = now
  // THE record. Panel tail frozen, socket still delivering.
  log.metric(NS, 'PANEL STALLED — tail frozen while transport advanced', {
    panelId,
    lastDbId: s.lastDbId,
    messageCount: s.messageCount,
    lastEventId: s.lastEventId,
    matchGap,
    eventGap,
    stalledMs,
    filterKey: s.filterKey,
    bufferKey: s.bufferKey,
  })
}

/** Forget a panel's state when its shape unmounts, so a remount starts clean. */
export function forgetPanel(panelId) { _panels.delete(panelId) }

/** @type {Map<string, {list: unknown, lastEventId: number}>} */
const _snapshots = new Map()

/**
 * SEAM 4 — did React get handed the identical array while the stream moved on?
 * That is a frozen panel at the React boundary, and it is the direct signal.
 *
 * `getLiveSnapshot` runs on every render, so this must not log per call. It logs
 * only when a *recompute* returns a reference-identical list AND the transport
 * has advanced since the last time we looked — which fires approximately never
 * in the healthy case.
 *
 * @param {string} viewKey
 * @param {readonly unknown[]} list
 * @param {number} lastEventId
 * @param {'cache-hit'|'recompute'} how
 */
export function noteSnapshot(viewKey, list, lastEventId, how) {
  const prev = _snapshots.get(viewKey)
  _snapshots.set(viewKey, { list, lastEventId })
  if (!prev || how !== 'recompute') return
  if (prev.list !== list) return
  const eventGap = lastEventId - prev.lastEventId
  if (eventGap < STALL_EVENT_GAP) return
  log.metric(NS, 'snapshot recomputed to an IDENTICAL list while transport advanced', {
    viewKey, eventGap, lastEventId, listLength: Array.isArray(list) ? list.length : null,
  })
}

export function forgetSnapshot(viewKey) { _snapshots.delete(viewKey) }

/**
 * SEAM 3 — keyed LiveView sharing. How many panels share one view, and does the
 * refcount drift? Emits only when the sharing count for a key changes.
 * @param {string} key
 * @param {'create'|'retain'|'release'} how
 * @param {number} refCount
 */
const _viewRefs = new Map()
export function noteViewRef(key, how, refCount) {
  if (_viewRefs.get(key) === refCount) return
  _viewRefs.set(key, refCount)
  if (how === 'release' && refCount <= 0) _viewRefs.delete(key)
  log.metric(NS, 'live view refcount changed', { key, how, refCount })
}

/**
 * SEAMS 1 & 2 — a subscriber touched a view that is already disposed. Silent in
 * the code today (`if (this.disposed) return`), so it can only be found here.
 * @param {string} key
 * @param {'notify'|'subscribe'|'retain'} op
 */
export function noteDisposedViewTouched(key, op) {
  log.metric(NS, 'operation on a DISPOSED live view', { key, op })
}

/**
 * SEAM 5 — which branch `projectStoreResult` took. Emits on branch change only;
 * carries the run length of the previous branch so a path that silently stops
 * being taken is visible.
 * @param {'replace'|'upsert'|'dropped'} branch
 * @param {number} lastEventId
 */
let _lastBranch = null
let _branchRun = 0
export function noteProjection(branch, lastEventId) {
  if (branch === _lastBranch) { _branchRun++; return }
  const prev = _lastBranch
  const run = _branchRun
  _lastBranch = branch
  _branchRun = 1
  if (prev === null) return
  log.metric(NS, 'store→view projection branch changed', { from: prev, to: branch, priorRun: run, lastEventId })
}

/**
 * SEAM 6 — a per-panel buffer rejected an event by filter. Throttled hard: this
 * is normal traffic (every panel drops most events), so it is only useful as a
 * rate. Emits a rolled-up count at most once a minute, per buffer.
 * @param {string} bufferKey
 */
const _drops = new Map()
const DROP_ROLLUP_MS = 60_000
/** @param {string} bufferKey @param {number} lastEventId @param {Record<string,unknown>|null} [suspect] */
// --- Filter name → id resolution -------------------------------------------
//
// A chat event carries participants as raw `fleet:` ids only; the name a filter
// term uses lives in the roster. `hydrateFleetAgentsForFilter` resolves each
// name via /api/agents/lookup and is the ONLY thing that can resolve an agent
// the paged roster doesn't carry. Recording what it resolved to gives us the
// two exact signals below — no adjacency, no "a participant happened to be
// unhydrated" noise.
/** @type {Map<string, Set<string>>} name → resolved fleet ids */
const _filterNameIds = new Map()

/**
 * Called after a name lookup completes. An EMPTY result is chief3's mechanism
 * caught at its source: this panel's name will never resolve for the life of
 * the tab, because nothing re-runs hydration unless the filter changes — so
 * every message from that agent is dropped and radio shows all of them.
 * @param {string} name
 * @param {readonly string[]} ids
 * @param {string} [outcome] 'ok' | 'http-<status>' | 'threw:<name>' | 'unknown'
 */
export function recordFilterNameIds(name, ids, outcome = 'unknown') {
  const set = new Set(ids)
  const had = _filterNameIds.get(name)
  _filterNameIds.set(name, set)
  if (set.size > 0) {
    if (had && had.size === 0) {
      log.metric(NS, 'filter name recovered after resolving to nothing', { name, ids: [...set], outcome })
    }
    return
  }
  // Empty. WHICH empty decides whether this is a fault.
  if (outcome === 'ok') {
    // The server answered and no agent carries this name. Correct, not a bug —
    // this is what an id fragment or a typo in a filter term looks like. The
    // panel will never match by name, and that is the filter's own doing.
    log.metric(NS, 'filter name matches no agent (server answered; not a fault)', { name })
    return
  }
  // The lookup did not complete. Nothing re-runs hydration unless the filter
  // changes, so this name is unresolvable for the life of the tab: every message
  // from that agent is dropped by the panel while radio still shows it.
  log.metric(NS, 'FILTER NAME LOOKUP FAILED — unresolvable until refilter', { name, outcome })
}

/** Ids a filter name is known to resolve to, or null if never looked up. */
export function filterNameIds(name) { return _filterNameIds.get(name) || null }

/**
 * @param {string} bufferKey
 * @param {number} lastEventId
 * @param {Record<string, unknown>|null} [suspect]
 */
export function noteBufferDrop(bufferKey, lastEventId, suspect = null) {
  // The self-checking half, and it must be EXACT — an earlier version of this
  // fired whenever any participant was unhydrated and the filter held any name,
  // which flags drops that are correct. That is the same defect as the withdrawn
  // stall verdict: a flag on a condition adjacent to the bug. The caller now
  // only passes a suspect when the dropped event's participant IS one of the
  // ids this panel's own filter name resolves to — i.e. resolving would have
  // flipped the verdict and the panel would have shown this message.
  if (suspect) {
    log.metric(NS, 'DROPPED a message from the very agent this panel filters on', {
      bufferKey, lastEventId, ...suspect,
    })
    return
  }
  const now = Date.now()
  let d = _drops.get(bufferKey)
  if (!d) { d = { n: 0, since: now }; _drops.set(bufferKey, d) }
  d.n++
  if (now - d.since < DROP_ROLLUP_MS) return
  log.metric(NS, 'buffer filter-drop rate', { bufferKey, drops: d.n, windowMs: now - d.since, lastEventId })
  d.n = 0
  d.since = now
}

/**
 * SEAM 8 — follow-intent transitions, so "rendered but scrolled away" is cleanly
 * separated from "not rendered at all". Already the subject of 14 `chat-scroll`
 * debug calls that never write; this is the always-on subset that matters.
 * @param {string} panelId
 * @param {'follow-off'|'follow-on'|'filter-reset'|'hard-lock'} action
 * @param {object} data
 */
export function noteFollowTransition(panelId, action, data) {
  log.metric(NS, 'follow intent changed', { panelId, action, ...data })
}

// --- Census -----------------------------------------------------------------
//
// Everything above is transition-only, which on 2026-07-25 turned out to be a
// design bug I caught by trying to verify it: with one panel per view key and a
// steady stream, NOTHING above ever fires, so the instrument is indistinguishable
// from an instrument that isn't running. That is the same "a surface asserting
// the opposite of the true state" failure this work exists to diagnose.
//
// So: one slow heartbeat. Once a minute, one record per panel carrying the
// panel's last known tail and the CURRENT transport high-water mark. It gives a
// positive liveness signal, and it makes a freeze readable straight out of
// client.log as a time series — panel tail flat, lastEventId climbing — instead
// of depending on a threshold having tripped.
//
// Volume: ~5 records/minute against a ~26 KB live-perf sample every 10s. Noise
// floor, not a hot path.

const CENSUS_MS = 60_000
let _censusTimer = null
let _getLastEventId = () => 0

export function startFreezeCensus(getLastEventId) {
  if (typeof getLastEventId === 'function') _getLastEventId = getLastEventId
  if (_censusTimer || typeof window === 'undefined') return
  _censusTimer = setInterval(() => {
    if (_panels.size === 0) return
    const lastEventId = _getLastEventId()
    const now = Date.now()
    const panels = []
    for (const [panelId, st] of _panels) {
      panels.push({
        panelId,
        lastDbId: st.lastDbId,
        messageCount: st.count,
        // NULL, not a number, when this panel has no baseline. `eventIdAtLastChange`
        // is whatever the mark read when the tail last moved, and a panel whose tail
        // last moved before the tab's first live push captured 0 — so the subtraction
        // reports the whole event-id space as lag. Observed the hour the mark was
        // restored: `lastEventId=2665434` with `behindBy=2665434` on both panels of a
        // two-minute-old session, and it persists until that panel next advances,
        // which on a quiet panel is exactly the case a census is read to investigate.
        // A number computed from a baseline that does not exist is worse than the
        // constant 0 this replaced, because it reads as a finding.
        behindBy: st.eventIdAtLastChange ? lastEventId - st.eventIdAtLastChange : null,
        staleMs: now - st.tAtLastChange,
        stalled: st.stalled,
      })
    }
    log.metric(NS, 'panel census', { lastEventId, panelCount: panels.length, panels })
  }, CENSUS_MS)
  _censusTimer?.unref?.()
}
