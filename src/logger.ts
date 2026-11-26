/**
 * Logger — permanent, leveled logging. Never delete log lines.
 *
 * Usage:
 *   import { log } from './logger'
 *   log.debug('fleet', 'checkSelection', { state, hasSelected })
 *   log.info('fleet', 'layout mode entered')
 *   log.warn('fleet', 'stuck brush detected', { state })
 *
 * Output: a call goes to BOTH (1) the browser console and (2) the server log
 * sink at POST /api/log (appended to ~/.config/tlda/client.log) — but only when
 * its level beats the namespace threshold. The level gates both; below it, the
 * call is a no-op (no console, no POST). This keeps a chatty debug/diagnostic
 * namespace from flooding the file + pegging the renderer with a POST per event.
 *
 * Control levels via URL param or localStorage (applies to file + console):
 *   ?log=debug            — all namespaces at debug
 *   ?log=fleet:debug      — fleet namespace at debug, others at warn
 *   ?log=fleet:debug,hud:info  — per-namespace levels
 *   localStorage.setItem('tlda-log', 'fleet:debug')
 *
 * Levels: debug < info < warn < error < off
 * Default threshold: warn — only warn/error are captured (console + file).
 * Turn a namespace up to debug/info to capture its diagnostics when you need them.
 *
 * ---------------------------------------------------------------------------
 * DO NOT IMPORT THIS MODULE FROM ANYTHING THAT MUST SURVIVE EARLY FAILURE.
 *
 * Its module-scope initialiser (below, under "Initialize from URL param or
 * localStorage") reads `window.location.search` and `localStorage` with NO
 * guard. `localStorage` throws — not returns null, throws — in a sandboxed
 * iframe, with cookies blocked, and historically in Safari private browsing. So
 * importing this module can throw before a single line of your code runs, and
 * the failure is a blank page.
 *
 * That is survivable for ordinary callers, which are already downstream of the
 * app booting. It is fatal for anything whose job is to be there when the app
 * does NOT boot: a crash handler, an error reporter, a bootstrap probe. Import
 * it from one of those and you have put the most throw-prone module in the
 * bundle in front of the code that exists to report throws — and the report you
 * would have gotten is the one you lose.
 *
 * `crashBeacon.ts` is the worked example. It imports nothing, and this module
 * PUSHES the session id into it (see `setCrashSessionId` below) rather than
 * being imported for it. If you need something from here in early code, invert
 * it the same way.
 *
 * Fixing the initialiser to fail soft would remove the hazard and is a fine
 * thing to do. Until someone does, this is the constraint.
 * ---------------------------------------------------------------------------
 */

import { clientLogSinkEnabled, clientLogUrl, setCrashSessionId } from './crashBeacon.ts'

type Level = 'debug' | 'info' | 'warn' | 'error' | 'off'

const LEVEL_ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3, off: 4 }

let _globalLevel: Level = 'warn'
const _nsLevels: Record<string, Level> = {}

function parseConfig(config: string) {
  if (!config) return
  for (const part of config.split(',')) {
    const [nsOrLevel, level] = part.split(':')
    if (level) {
      _nsLevels[nsOrLevel] = level as Level
    } else {
      _globalLevel = nsOrLevel as Level
    }
  }
}

// Initialize from URL param or localStorage
if (typeof window !== 'undefined') {
  const urlParam = new URLSearchParams(window.location.search).get('log')
  const stored = localStorage.getItem('tlda-log')
  parseConfig(urlParam || stored || '')
}

function shouldLog(ns: string, level: Level): boolean {
  const threshold = _nsLevels[ns] || _globalLevel
  return LEVEL_ORDER[level] >= LEVEL_ORDER[threshold]
}

// --- Server sink: batched POST to /api/log ---
// Every log() call (regardless of console threshold) is queued and flushed
// to ~/.config/tlda/client.log via the server. Batched so a chatty namespace
// doesn't fire N requests per frame.
type LogEntry = { ts: string; level: Level; ns: string; msg: string; data?: any; session?: string }
type InFlightBatch = { deliveryId: string; entries: LogEntry[] }
const _queue: LogEntry[] = []
let _inFlight: InFlightBatch | null = null
let _sending = false
let _batchSequence = 0
let _flushTimer: ReturnType<typeof setTimeout> | null = null
const FLUSH_DELAY_MS = 250
const MAX_QUEUE = 200
const MAX_RETRY_DELAY_MS = 15_000
let _retryDelayMs = FLUSH_DELAY_MS
const perfDelivery = { queued: 0, acknowledged: 0, dropped: 0, failedAttempts: 0, lastError: null as string | null }
const isPerfEntry = (entry: LogEntry) => entry.ns === 'live-perf' || entry.ns === 'socket-transition'
const perfCount = (entries: LogEntry[]) => entries.filter(isPerfEntry).length

export function perfLogDeliverySnapshot() {
  return { ...perfDelivery, pending: perfCount(_queue) + perfCount(_inFlight?.entries || []) }
}

// Stable per-tab session id so the log shows which window said what.
const _session = (() => {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return (crypto as any).randomUUID().slice(0, 8)
  }
  return Math.random().toString(36).slice(2, 10)
})()

// Handed to the crash beacon so it stamps the SAME id rather than minting its
// own. A crash is only useful next to what the tab was doing when it died, and
// that join is this string. There are already two session-id spaces in the
// client log; a third, appearing only on the lines that matter most, would make
// the crash the one event nothing could be correlated with.
//
// PUSHED, not pulled, and the direction is the point: the beacon is the first
// import in `main.tsx` and must import nothing, because this very module reads
// `localStorage` and `window.location.search` unguarded a few lines above and
// throws in a sandboxed iframe or with cookies blocked. See `crashBeacon.ts`.
setCrashSessionId(_session)

// Drop oldest if the queue grows unbounded (e.g. server unreachable for a long
// time). This cap is the backpressure and applies to retried lines too.
function trimQueue() {
  if (_queue.length > MAX_QUEUE) perfDelivery.dropped += perfCount(_queue.splice(0, _queue.length - MAX_QUEUE))
}

function scheduleFlush(delayMs: number) {
  if (_flushTimer) return
  _flushTimer = setTimeout(flush, delayMs)
  ;(_flushTimer as { unref?: () => void } | null)?.unref?.()
}

function enqueue(entry: LogEntry) {
  if (typeof window === 'undefined' || !clientLogSinkEnabled()) return
  _queue.push(entry)
  if (isPerfEntry(entry)) perfDelivery.queued += 1
  trimQueue()
  scheduleFlush(FLUSH_DELAY_MS)
}

function retry() {
  _retryDelayMs = Math.min(_retryDelayMs * 2, MAX_RETRY_DELAY_MS)
  scheduleFlush(_retryDelayMs)
}

// The Fetch standard refuses a keepalive request once in-flight keepalive
// bodies would exceed 64 KiB, and the refusal is a network error. A batch over
// that size therefore failed on every retry, and since a batch is retried until
// it lands, the tab's logger stopped for good: on 2026-10-24 one of Skip's tabs
// went silent at 00:10 behind a 61 KB `reconnect agent refresh settled` row and
// stayed silent for its remaining 19 hours. Such a batch is sent without
// keepalive, which only matters for a flush during page unload.
const KEEPALIVE_BODY_BYTES = 60_000

// A 4xx other than a timeout or rate limit is the server rejecting the batch
// itself. Transient failures (network errors, 5xx, 408, 429) keep retrying;
// a rejected batch is dropped after this many answers so newer rows can flow.
const MAX_PERMANENT_REJECTIONS = 3
let _inFlightRejections = 0
function isPermanentRejection(status: number) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429
}

async function post(batch: InFlightBatch) {
  _sending = true
  try {
    const body = JSON.stringify(batch)
    const response = await fetch(clientLogUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: new TextEncoder().encode(body).length <= KEEPALIVE_BODY_BYTES,
    })
    if (!response.ok) {
      perfDelivery.failedAttempts += perfCount(batch.entries) ? 1 : 0
      perfDelivery.lastError = `client log HTTP ${response.status}`
      if (!isPermanentRejection(response.status)) return retry()
      // The server refused this batch as such; sending it again will not
      // change the answer, and while it is retried nothing newer is sent.
      _inFlightRejections += 1
      if (_inFlightRejections < MAX_PERMANENT_REJECTIONS) return retry()
      console.warn(`[logger] dropped ${batch.entries.length} log entries: /api/log answered ${response.status} ${MAX_PERMANENT_REJECTIONS} times`)
      perfDelivery.dropped += perfCount(batch.entries)
    } else {
      perfDelivery.acknowledged += perfCount(batch.entries)
    }
    if (_inFlight?.deliveryId === batch.deliveryId) _inFlight = null
    _inFlightRejections = 0
    _retryDelayMs = FLUSH_DELAY_MS
    if (_queue.length) scheduleFlush(FLUSH_DELAY_MS)
  } catch (error) {
    perfDelivery.failedAttempts += perfCount(batch.entries) ? 1 : 0
    perfDelivery.lastError = error instanceof Error ? error.message : String(error)
    retry()
  } finally {
    _sending = false
  }
}

function flush() {
  _flushTimer = null
  if (_sending) return
  if (typeof navigator !== 'undefined' && !navigator.onLine) return
  if (!_inFlight && _queue.length) {
    _inFlight = {
      deliveryId: `${_session}:${++_batchSequence}`,
      entries: _queue.splice(0, _queue.length),
    }
  }
  if (_inFlight) void post(_inFlight)
}

if (typeof window !== 'undefined') {
  // Best-effort flush on tab close so the last events make it to the file.
  window.addEventListener('beforeunload', flush)
  window.addEventListener('pagehide', flush)
  window.addEventListener('online', () => scheduleFlush(0))
}

function makeLogger(level: Level, consoleFn: (...args: any[]) => void) {
  return (ns: string, msg: string, data?: any) => {
    // Level gates BOTH the server sink AND the console (default threshold: warn).
    // Previously the sink captured every call regardless of level, so a chatty
    // debug/diagnostic namespace flooded ~/.config/tlda/client.log + fired a
    // POST per event and pegged the renderer. Now a namespace must be turned up
    // (e.g. ?log=chat-scroll:debug) to be captured — same control for file + console.
    if (!shouldLog(ns, level)) return
    enqueue({ ts: new Date().toISOString(), level, ns, msg, data, session: _session })
    const prefix = `[${ns}]`
    if (data !== undefined) {
      consoleFn(prefix, msg, data)
    } else {
      consoleFn(prefix, msg)
    }
  }
}

export const log = {
  debug: makeLogger('debug', console.debug),
  info: makeLogger('info', console.info),
  warn: makeLogger('warn', console.warn),
  error: makeLogger('error', console.error),

  /** True when a namespace would emit at this level; use to guard expensive diagnostics. */
  isEnabled(ns: string, level: Level = 'debug') {
    return shouldLog(ns, level)
  },

  /** Change console level at runtime: log.setLevel('debug') or log.setLevel('fleet', 'debug') */
  setLevel(nsOrLevel: string, level?: Level) {
    if (level) {
      _nsLevels[nsOrLevel] = level
    } else {
      _globalLevel = nsOrLevel as Level
    }
  },

  /** Server-sink-only metric: ALWAYS captured to ~/.config/tlda/client.log (no
   *  console, no level gate). For low-volume telemetry (e.g. pan frame-health)
   *  that we want on disk by default without turning a namespace up or spamming
   *  the console. Still batched + queue-capped, so it can't flood the renderer. */
  metric(ns: string, msg: string, data?: any) {
    enqueue({ ts: new Date().toISOString(), level: 'info', ns, msg, data, session: _session })
  },

  /** Flush queued entries to the server sink immediately. */
  flush,
}

// Expose on window for console access: log.setLevel('debug') / log.flush()
if (typeof window !== 'undefined') {
  (window as any).__log = log
}
