// Deck-reload telemetry: the version-indicator value vs the actually-rendered
// content, recorded per reload on the existing live-perf recordEvent path
// (namespace live-perf: durable client.log plus the diagnostics ring).
// Follows the uiIntentTelemetry pattern: a pure payload builder (unit-tested)
// plus a guarded emit that can never throw into reload code.

type DeckReloadProbe = {
  recordEvent?: (type: string, detail?: Record<string, unknown>) => void
}

export type DeckReloadTrigger = {
  /** Firing sentinel commit hash (authoritative, from the observer). */
  commitHash: string | null
  /** Sentinel publish time, wall ms (joins queue created time by acceptSeq). */
  buildReadyAt: number | null
  sourceRevision: string | null
  acceptSeq: number | null
  /** Monotonic fire time for client spans. */
  tFire: number
  /** Wall fire time for publish-to-rendered spans. */
  wallFire: number
}

export type DeckReloadPut = {
  shapeId: string
  token: string | null
}

export type DeckReloadRendered = {
  shapeId: string
  slideCount: number | null
  titles: string[] | null
  readyState: string | null
  links: number | null
  nullLinks: number | null
  rules: number | null
  geomW: number | null
  geomH: number | null
  unreadable: boolean
}

// The html path reports no per-page failures (failedPages is svg-only), so a
// bad load surfaces per shape as rendered.unreadable rather than as an outcome.
export type DeckReloadOutcome = 'ok' | 'no-shapes' | 'error'

export type DeckReloadReport = {
  trigger: DeckReloadTrigger
  previousCount: number
  freshCount: number
  puts: DeckReloadPut[]
  refreshed: number
  rendered: DeckReloadRendered[]
  /** Monotonic time right after the URL puts landed in the store. */
  tPuts: number | null
  /** Monotonic time when the reload waits settled. */
  tSettled: number | null
  wallSettled: number | null
  outcome: DeckReloadOutcome
  error: string | null
}

const MAX_TITLES = 40
const MAX_TITLE_CHARS = 60

export function deckReloadNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

export function deckReloadWallMs(): number {
  return Date.now()
}

function liveProbe(): DeckReloadProbe | null {
  if (typeof window === 'undefined') return null
  return (window as unknown as { __livePerfProbe?: DeckReloadProbe }).__livePerfProbe || null
}

function spanMs(later: number | null, earlier: number | null): number | null {
  if (later == null || earlier == null) return null
  return Math.max(0, Math.round(later - earlier))
}

function shortHash(hash: string | null): string | null {
  if (!hash) return null
  return hash.slice(0, 7)
}

function capTitles(titles: string[] | null): string[] | null {
  if (!titles) return null
  return titles.slice(0, MAX_TITLES).map(t => t.slice(0, MAX_TITLE_CHARS))
}

export function buildDeckReloadDetail(report: DeckReloadReport): Record<string, unknown> {
  return {
    trigger: {
      commitHash: shortHash(report.trigger.commitHash),
      buildReadyAt: report.trigger.buildReadyAt,
      sourceRevision: report.trigger.sourceRevision ? report.trigger.sourceRevision.slice(0, 12) : null,
      acceptSeq: report.trigger.acceptSeq,
    },
    slides: { previous: report.previousCount, fresh: report.freshCount },
    puts: report.puts.map(p => ({ shapeId: p.shapeId, token: p.token ? p.token.slice(-8) : null })),
    refreshed: report.refreshed,
    rendered: report.rendered.map(r => ({
      shapeId: r.shapeId,
      slideCount: r.slideCount,
      titles: capTitles(r.titles),
      readyState: r.readyState,
      links: r.links,
      nullLinks: r.nullLinks,
      rules: r.rules,
      geomW: r.geomW,
      geomH: r.geomH,
      unreadable: r.unreadable,
    })),
    timingMs: {
      fireToPuts: spanMs(report.tPuts, report.trigger.tFire),
      putsToSettled: spanMs(report.tSettled, report.tPuts),
      publishToRendered: spanMs(report.wallSettled, report.trigger.buildReadyAt),
    },
    outcome: report.outcome,
    error: report.error,
  }
}

function fmtMs(value: number | null): string {
  return value == null ? '-' : String(value)
}

export function emitDeckReloadTelemetry(report: DeckReloadReport): void {
  try {
    const detail = buildDeckReloadDetail(report)
    liveProbe()?.recordEvent?.('deck-reload', detail)
    const timing = detail.timingMs as { fireToPuts: number | null; putsToSettled: number | null; publishToRendered: number | null }
    const renderedCount = report.rendered.length > 0
      ? report.rendered.map(r => (r.slideCount == null ? '-' : String(r.slideCount))).join(',')
      : '-'
    console.log(
      `[Reload] deck-reload seq=${report.trigger.acceptSeq ?? '-'} ` +
      `hash=${shortHash(report.trigger.commitHash) ?? '-'} ` +
      `slides=${report.previousCount}→${report.freshCount} ` +
      `puts=${report.puts.length} rendered=${renderedCount} ` +
      `outcome=${report.outcome} ` +
      `fire2puts=${fmtMs(timing.fireToPuts)} ` +
      `puts2settled=${fmtMs(timing.putsToSettled)} ` +
      `publish2rendered=${fmtMs(timing.publishToRendered)}`,
    )
  } catch {
    // Telemetry must never throw into reload code.
  }
}

export function findIframeByToken(token: string | null): HTMLIFrameElement | null {
  try {
    if (!token) return null
    const doc = typeof globalThis.document === 'undefined' ? null : globalThis.document
    if (!doc || typeof doc.querySelectorAll !== 'function') return null
    const frames = Array.from(doc.querySelectorAll('iframe'))
    return frames.find(f => (f.getAttribute('data-tlda-loaded-url') || f.getAttribute('src') || '').includes(token)) || null
  } catch {
    return null
  }
}

const emptyRendered = (shapeId: string): DeckReloadRendered => ({
  shapeId,
  slideCount: null,
  titles: null,
  readyState: null,
  links: null,
  nullLinks: null,
  rules: null,
  geomW: null,
  geomH: null,
  unreadable: true,
})

export function readRenderedDeckIdentity(
  iframe: HTMLIFrameElement | null | undefined,
  shapeId: string,
): DeckReloadRendered {
  try {
    const doc = iframe?.contentDocument
    if (!doc || typeof doc.querySelector !== 'function') return emptyRendered(shapeId)
    const pages = doc.querySelectorAll('.reveal .slides .scroll-page')
    const heads = Array.from(
      doc.querySelectorAll('.reveal .slides .scroll-page h1, .reveal .slides .scroll-page h2'),
    ).map(h => (h.textContent || '').trim().slice(0, MAX_TITLE_CHARS))
    const links = Array.from(doc.querySelectorAll('link[rel="stylesheet"]'))
    let nullLinks = 0
    let rules = 0
    for (const link of links) {
      const sheet = (link as HTMLLinkElement).sheet
      if (!sheet) {
        nullLinks += 1
        continue
      }
      try {
        rules += sheet.cssRules.length
      } catch {
        // Cross-origin or unreadable sheet: counted as present, rules unknown.
      }
    }
    const reveal = doc.querySelector('.reveal')
    let geomW: number | null = null
    let geomH: number | null = null
    if (reveal && typeof reveal.getBoundingClientRect === 'function') {
      const box = reveal.getBoundingClientRect()
      geomW = Math.round(box.width)
      geomH = Math.round(box.height)
    }
    return {
      shapeId,
      slideCount: pages.length,
      titles: heads.slice(0, MAX_TITLES),
      readyState: doc.readyState || null,
      links: links.length,
      nullLinks,
      rules,
      geomW,
      geomH,
      unreadable: false,
    }
  } catch {
    return emptyRendered(shapeId)
  }
}

