import { shortRevision } from './build-currency.mjs'

// Client-side state and text for the structured build-queue display.
//
// The server emits one `signal:build-queue` event per unit start, unit
// completion, and build end. This module reduces that stream into Now /
// Next-background / Last-result state and formats it. Pure: no React, no
// DOM, so the pill stays a thin subscriber.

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
    unit: signal.unit,
    reason: signal.reason,
    remainder: [...(signal.remainder || [])],
    remainderTotal: signal.remainderTotal ?? (signal.remainder || []).length,
    visible: [...(signal.visible || [])],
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
    failedUnits: [...(signal.failedUnits || [])],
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
    // The finished unit stays the named Now until the next start arrives
    // (milliseconds away); only the remainder moves. A stopped queue has
    // no Now — its terminal event follows with the disposition.
    if (signal.stopped) return { ...state, current: null }
    return {
      ...state,
      current: {
        ...state.current,
        remainder: [...(signal.remainder || [])],
        remainderTotal: signal.remainderTotal ?? (signal.remainder || []).length,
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

export function isViewedUnit(unit, pageSourceFile) {
  if (!unit?.key || !pageSourceFile) return false
  const key = normalizeClientSource(unit.key)
  const page = normalizeClientSource(pageSourceFile)
  if (key === page) return true
  // The worker reports executor-absolute roots while the page carries the
  // project-relative source. Match on trailing segments, never on the bare
  // filename — two chapters can share a basename.
  return key.endsWith(`/${page}`) || page.endsWith(`/${key}`)
}

const REASON_WORDS = {
  changed: 'edited',
  visible: 'viewed',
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

// The wire carries the precise executor identity (a full hostname); the
// one-line pill shows the short form. Panel detail keeps the full label.
export function shortExecutorLabel(label) {
  return String(label || '').replace(/\.internal$/, '').replace(/^tlda-/, '')
}

function executorWord(executor) {
  return shortExecutorLabel(executor?.label) || null
}

function executorFull(executor) {
  return executor?.label || null
}

// The stable one-line primary label. Active build: position, unit, reason,
// viewed mark, queued count, executor. Recent terminal: the result.
export function queueSummaryLabel({ current, last, viewedSourceFile, recentTerminal }) {
  if (current?.unit) {
    const parts = [`compiling ${current.unit.index + 1}/${current.unit.total} ${shortRoot(current.unit.root)}`]
    if (current.reason) parts.push(reasonWord(current.reason))
    if (isViewedUnit(current.unit, viewedSourceFile)) parts.push('viewing')
    if (current.remainderTotal > 0) parts.push(`+${current.remainderTotal} queued`)
    const executor = executorWord(current.executor)
    if (executor) parts.push(executor)
    return parts.join(' · ')
  }
  if (recentTerminal && last) {
    return terminalText(last)
  }
  return null
}

function terminalText(last) {
  const executor = executorWord(last.executor)
  const suffix = executor ? ` · ${executor}` : ''
  switch (last.disposition) {
    case 'built': return `done${suffix}`
    case 'partial': {
      const n = last.failedUnits.length
      return `done with ${n} failed${suffix}`
    }
    case 'failed': {
      const names = last.failedUnits.slice(0, 2).map(shortRoot).join(', ')
      return `failed${names ? ` ${names}` : ''}${suffix}`
    }
    case 'superseded': return `superseded${suffix}`
    default: return `done${suffix}`
  }
}

// The persistent idle line: the Last result section in one line, so the
// result — and the click that opens the full panel — survives the fade.
export function queueLastCompact({ last }) {
  if (!last) return null
  return `Last: ${terminalText(last)}`
}

// The three detail sections for the expanded panel, as plain data.
export function queueDetailSections({ current, last, viewedSourceFile }) {
  const now = !current?.unit ? { state: 'idle', lines: ['idle — no unit rendering'] } : {
    state: 'active',
    lines: [
      `${current.unit.index + 1}/${current.unit.total} ${current.unit.root} (${current.unit.kind})`,
      `reason: ${reasonWord(current.reason)}${isViewedUnit(current.unit, viewedSourceFile) ? ' · this is the open document' : ''}`,
      `revision: ${shortRevision(current.revision) || current.revision}${executorFull(current.executor) ? ` · ${executorFull(current.executor)}` : ''}`,
    ],
  }
  const nextLines = []
  for (const root of (current?.remainder || [])) nextLines.push(root)
  const hidden = (current?.remainderTotal ?? 0) - (current?.remainder || []).length
  if (hidden > 0) nextLines.push(`+${hidden} more`)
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
    if (last.failedUnits.length > 0) lastLines.push(`failed: ${last.failedUnits.join(', ')}`)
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
