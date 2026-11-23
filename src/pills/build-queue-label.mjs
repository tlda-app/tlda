import { shortRevision } from './build-currency.mjs'
import { timeShort } from '../../shared/time-short.mjs'

// Client-side state and text for the structured build-queue display.
//
// The server emits one `signal:build-queue` event per build start and build
// end. This module reduces that stream into Now / Last-result state and
// formats it. Pure: no React, no DOM, so the pill stays a thin subscriber.
//
// The per-unit vocabulary this carried -- `compiling 3/35 chapter-bootstrap`,
// "this is the open document", a remainder of queued roots, `failedUnits` --
// went with the per-document build it described. A build is one project build,
// so progress names the revision and its executor. Nothing here is retained
// against a producer that might return.

export function initialQueueState() {
  return { current: null, last: null, lastTs: 0 }
}

// A seed from the server's cached last value (mount recovery). Live events
// arrive bus-ordered; only the seed can be stale, so it applies only when
// newer than everything already reduced — and only inside the signal's
// replay window, the same ephemerality the room replay honors. A seed older
// than that is a build nobody is running anymore, not state to restore.
export function applyQueueSeed(state, cached, maxAgeMs = 0) {
  if (!cached || typeof cached !== 'object') return state
  const ts = cached.timestamp || 0
  if (ts <= (state.lastTs || 0)) return state
  if (!(ts > 0 && Date.now() - ts < maxAgeMs)) return state
  return reduceQueueSignal(state, cached)
}

function snapshotCurrent(signal) {
  return {
    revision: signal.revision,
    acceptSeq: signal.acceptSeq,
    reason: signal.reason,
    executor: signal.executor ?? null,
    pendingJobs: [...(signal.pendingJobs || [])],
    pendingCount: signal.pendingCount ?? (signal.pendingJobs || []).length,
    timestamp: signal.timestamp,
  }
}

function snapshotLast(signal) {
  return {
    revision: signal.revision,
    acceptSeq: signal.acceptSeq,
    disposition: signal.disposition,
    preemptedBy: signal.preemptedBy ?? null,
    executor: signal.executor ?? null,
    timestamp: signal.timestamp,
  }
}

export function reduceQueueSignal(state, signal) {
  state = { ...state, lastTs: Math.max(state.lastTs || 0, (signal && signal.timestamp) || 0) }
  if (!signal || signal.stage === 'started') {
    if (!signal) return state
    // A newer-or-equal revision replaces Now; an older one is a late
    // duplicate from a worker that already lost the race.
    if (state.current && signal.acceptSeq < state.current.acceptSeq) return state
    return { ...state, current: snapshotCurrent(signal) }
  }
  if (signal.stage === 'completed') {
    if (!state.current || signal.acceptSeq !== state.current.acceptSeq) return state
    // The finished build stays the named Now until the next start arrives
    // (milliseconds away). A stopped queue has
    // no Now — its terminal event follows with the disposition.
    if (signal.stopped) return { ...state, current: null }
    return {
      ...state,
      current: {
        ...state.current,
        timestamp: signal.timestamp,
      },
    }
  }
  if (signal.stage === 'terminal') {
    let current = state.current
    // Only this line or a newer one clears Now: a loser's superseded
    // terminal must not blank a winner already rendering.
    if (current && signal.acceptSeq >= current.acceptSeq) current = null
    const last = !state.last || signal.acceptSeq >= state.last.acceptSeq
      ? snapshotLast(signal)
      : state.last
    return { ...state, current, last }
  }
  return state
}

// The engine compares normalized roots; the open page carries its source
// file in whatever prefix form the loader wrote. Normalize the page side
// the same way before comparing.
export function normalizeClientSource(file) {
  return String(file || '')
    .replace(/\\/g, '/')
    .replace(/^\.?\/+/, '')
    .replace(/\.handout\.qmd$/i, '.qmd')
}

const REASON_WORDS = {
  changed: 'edited',
  stale: 'dependency',
  queued: 'queued',
}

export function reasonWord(reason) {
  return REASON_WORDS[reason] || 'queued'
}

export function shortRoot(root) {
  const base = String(root || '').split('/').pop()
  return base.replace(/\.qmd$/i, '') || String(root || '')
}

function executorFull(executor) {
  return executor?.label || null
}

// The stable one-line primary label. Active build: revision, reason, queued
// count, and what is being built. Recent terminal: the result and what it was
// for. `subject` names the project or the documents the result concerns; the
// executor's host told a person nothing ("Last: done · 127.0.0.1", app-pm
// 2026-11-11) and stays in the panel's detail lines.
/** @param {{ current?: any, last?: any, recentTerminal?: boolean, subject?: string | null }} input */
export function queueSummaryLabel({ current, last, recentTerminal, subject = null }) {
  if (current?.revision) {
    const parts = [`building ${shortRevision(current.revision) || current.revision}`]
    if (current.reason) parts.push(reasonWord(current.reason))
    if (current.pendingCount > 0) parts.push(`+${current.pendingCount} queued`)
    if (subject) parts.push(subject)
    return parts.join(' · ')
  }
  if (recentTerminal && last) {
    return terminalText(last, subject)
  }
  return null
}

/** @param {any} last @param {string | null} [subject] */
function terminalText(last, subject = null) {
  const suffix = subject ? ` · ${subject}` : ''
  switch (last.disposition) {
    case 'built': return `done${suffix}`
    case 'partial': return `done with failures${suffix}`
    case 'failed': return `failed${suffix}`
    case 'superseded': return `superseded${suffix}`
    default: return `done${suffix}`
  }
}

// The persistent idle line: the Last result section in one line, so the
// result — and the click that opens the full panel — survives the fade.
/** @param {{ last?: any, subject?: string | null, now?: Date }} input */
export function queueLastCompact({ last, subject = null, now = new Date() }) {
  if (!last) return null
  if (last.disposition === 'built' && last.timestamp) return `built ${timeShort(last.timestamp, now)}`
  return `Last: ${terminalText(last, subject)}`
}

// The three detail sections for the expanded panel, as plain data.
export function queueDetailSections({ current, last }) {
  const now = !current?.revision ? { state: 'idle', lines: ['idle — nothing building'] } : {
    state: 'active',
    lines: [
      `reason: ${reasonWord(current.reason)}`,
      `revision: ${shortRevision(current.revision) || current.revision}${executorFull(current.executor) ? ` · ${executorFull(current.executor)}` : ''}`,
    ],
  }
  const nextLines = []
  for (const job of (current?.pendingJobs || [])) {
    nextLines.push(`queued revision ${shortRevision(job.revision) || job.revision} (·${job.acceptSeq})`)
  }
  const pendingHidden = (current?.pendingCount ?? 0) - (current?.pendingJobs || []).length
  if (pendingHidden > 0) nextLines.push(`+${pendingHidden} more queued revisions`)
  const next = nextLines.length > 0
    ? { state: 'queued', lines: nextLines }
    : { state: 'empty', lines: ['queue empty'] }
  const lastLines = []
  if (last) {
    const when = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(last.timestamp)
    lastLines.push(`${last.disposition} · ${shortRevision(last.revision) || last.revision} · ${when}${executorFull(last.executor) ? ` · ${executorFull(last.executor)}` : ''}`)
    if (last.preemptedBy) {
      const by = last.preemptedBy.revision
        ? (shortRevision(last.preemptedBy.revision) || last.preemptedBy.revision)
        : `·${last.preemptedBy.acceptSeq}`
      lastLines.push(`superseded by ${by}`)
    }
  } else {
    lastLines.push('no completed build observed')
  }
  return { now, next, last: { state: last ? 'known' : 'unknown', lines: lastLines } }
}
