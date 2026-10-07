/**
 * What one ToC row is, and what to say about it.
 *
 * Two axes reach a row. The publication axis (here-only / preview /
 * published) says where the page is on the way to the class site; the
 * build axis (the currency below, plus the project's build state) says
 * whether the render is what he wrote. This resolves the two into one
 * light, one sentence, and at most one span.
 *
 * Pure: no editor, no fetch, tested directly.
 */

import { timeShort } from '../../shared/time-short.mjs'

/**
 * Whether the render of a row is as new as the source it came from. The stage
 * before the publication one: that one is about the class site, this one is
 * about the build, and a row can be behind at either.
 */
export type PageCurrency = 'current' | 'stale' | 'unrendered' | 'unknown'

/**
 * The light a row wears. The stage rings say where the page is on the way to
 * the class; the flat colours say something is standing between what he wrote
 * and the page — a build that did not succeed, a page never rendered, a page
 * older than its source, or a build still running.
 */
export type TocRowLight =
  | 'here-only' | 'preview' | 'published'
  | 'green' | 'yellow' | 'red'

export type TocTimingRow = {
  stage: 'here-only' | 'preview' | 'published' | null
  /** The comparison's own sentence — the publication axis, carried verbatim. */
  why: string
  currency?: PageCurrency | null
  /** The build that produced this page, when the surface reports it. */
  build?: { sourceRevision: string; buildId?: string | null } | null
  sourceEditedAt?: number | null
  renderedAt?: number | null
  behindMs?: number | null
  flipMs?: number | null
}

/** The stage, whether something errored, and the server's own sentence. */
export type TocMarkRow = TocTimingRow & { error: string | null }

/**
 * The comparison's verdict for one row: by page where there is one, by source
 * where there is not. The bullet and the deck chip share this, so the two
 * cannot disagree about what a row is.
 */
export function markForRow(
  marks: { byPage: ReadonlyMap<number, TocMarkRow>; bySource: ReadonlyMap<string, TocMarkRow> },
  h: { page?: number | null; source?: string | null },
): TocMarkRow | undefined {
  return h.page != null ? marks.byPage.get(h.page) : h.source ? marks.bySource.get(h.source) : undefined
}

/**
 * Which projects' marks this table of contents needs.
 *
 * A derived book shows every member's rows, so it fetches every member's
 * marks — one member's marks cannot colour another member's rows, because
 * every member numbers its pages from 1. Everything else shows one
 * project's rows and fetches one project's marks: the owner for a legacy
 * book, the mounted document otherwise.
 */
export function tocMarksProjects(args: { derived: boolean | undefined; memberKeys: readonly string[]; tocProjectName: string | undefined }): string[] {
  if (args.derived) return [...args.memberKeys]
  return args.tocProjectName ? [args.tocProjectName] : []
}

/**
 * Which fetched project a row reads its mark from.
 *
 * Derived-book rows carry their member as `targetFile`; every other row
 * reads the one fetched project. Null when the row names no fetchable
 * project — a derived row with no member — and the row stays unmarked,
 * which is what "we don't know" looks like rather than another member's
 * answer.
 */
export function tocMarksKeyForRow(args: { derived: boolean | undefined; targetFile?: string | null; tocProjectName: string | undefined }): string | null {
  if (args.derived) return args.targetFile || null
  return args.tocProjectName || null
}

/**
 * The last build of the project these rows belong to. Not per page: nothing
 * records that. `lastBuild` is when the build BEGAN — it is rewritten at the
 * start of every run — and `logModified` is when it stopped, which is the one
 * that dates a failure.
 */
export type TocBuildState = { status: string | null; lastBuild: string | null; logModified: string | null; reason?: string | null }
export const NO_BUILD: TocBuildState = { status: null, lastBuild: null, logModified: null, reason: null }

// A render that followed an edit by longer than this did not follow THAT edit:
// it is a rebuild of a page nobody touched, and the gap between them measures
// how long ago he last wrote it rather than how long the turnaround took. Long
// enough to cover a slow book build, short enough that nothing else lands in it.
export const FLIP_WINDOW_MS = 10 * 60 * 1000

export function span(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

export type TocRowState = {
  light: TocRowLight
  /** The bad cases, where the bullet becomes a caution glyph. */
  caution: boolean
  title: string
  /** What is shown on the row itself, when there is a span worth reading. */
  timing: string | null
}

/**
 * What one row is, and what to say about it.
 *
 * The order is the order things go wrong in: a build that did not succeed, then
 * a page the build never wrote, then a page older than its source, then a build
 * still running, and only then the class site. A row stops at the first of
 * those that is true, because that is the thing standing between what he wrote
 * and what he is looking at.
 *
 * Every line names the condition and carries the clock times it was read from.
 * Skip, 2026-09-19: "tooltips explaining issues on the toc would be cool btw
 * like is red just timing or a build error; is yellow that deoloy" — so the
 * text answers that question rather than spelling out the colour.
 */
/** The first meaningful line of a recorded failure, for a one-line affordance. */
function firstLine(reason: string | null | undefined): string | null {
  if (!reason) return null
  const line = String(reason).split('\n').map(part => part.trim()).find(Boolean)
  if (!line) return null
  return line.length > 160 ? `${line.slice(0, 157)}…` : line
}

export function rowState(row: TocTimingRow | undefined, build: TocBuildState, now: Date = new Date()): TocRowState | null {
  // FROM WHICH BUILD, when the row carries it. This is where the producing
  // revision is knowable: a book's chapters come from different builds, so the
  // document-level stamp cannot name one and this row can name its own. The time
  // alone was true but did not answer Skip's invariant — *"it should be possible
  // to identify which source/build produced the artifact currently being
  // displayed"* — and on a failed build the only revision on screen was the one
  // that failed.
  const from = row?.build?.sourceRevision ? ` from ${row.build.sourceRevision.slice(0, 7)}` : ''
  const rendered = row?.renderedAt != null
    ? `rendered ${timeShort(row.renderedAt, now)}${from}`
    : 'never rendered'
  const edited = row?.sourceEditedAt != null ? `edited ${timeShort(row.sourceEditedAt, now)}` : null

  if (build.status === 'error') {
    // Not "the build failed": a compile killed by the OS, one stopped for
    // running past its limit, and a document that does not compile all arrive
    // here as this one recorded state. The runner holds the child's exit code
    // and signal at the moment it fails and stores neither, so naming a cause
    // would be inventing one. A build that was CANCELLED is a different durable
    // state and is deliberately not drawn as this one — a newer revision taking
    // over is not a failure, and the row falls through to what its render
    // actually is.
    const when = build.logModified ? ` at ${timeShort(build.logModified, now)}` : ''
    // The recorded reason when there is one, and the old wording when there is
    // not — a build killed by the OS still arrives here with nothing stored, so
    // the honest sentence survives for that case rather than being replaced by a
    // confident blank.
    //
    // First line only: the journal's message carries the child's whole stderr,
    // and this is a tooltip. The full text is in the build log, which the
    // message does not tell the reader to go and read — it says what it knows.
    const why = firstLine(build.reason)
    const cause = why ? ` — ${why}` : ' — the system does not record why'
    return {
      light: 'red',
      caution: true,
      title: `The last build did not succeed${when}${cause}. This page: ${rendered}.`,
      timing: null,
    }
  }
  if (row?.currency === 'unrendered') {
    return {
      light: 'red',
      caution: true,
      title: edited
        ? `No render of this page exists. Its source was ${edited}.`
        : 'No render of this page exists.',
      timing: null,
    }
  }
  if (row?.currency === 'stale' && row.behindMs != null) {
    return {
      light: 'yellow',
      caution: true,
      title: `Older than what you wrote: ${edited}, ${rendered} — ${span(row.behindMs)} behind.`,
      timing: `${span(row.behindMs)} behind`,
    }
  }
  if (build.status === 'building') {
    const since = build.lastBuild ? ` since ${timeShort(build.lastBuild, now)}` : ''
    return { light: 'yellow', caution: false, title: `A build is running${since}. This page: ${rendered}.`, timing: null }
  }

  // Nothing is between him and this page, so the row goes back to saying where
  // it is on the way to the class. `current` is the weaker claim it sounds
  // like: modification time is the only oracle, so it means not detectably
  // stale rather than certainly current.
  const flip = row?.flipMs != null && row.flipMs <= FLIP_WINDOW_MS ? span(row.flipMs) : null
  const turnaround = flip ? ` Rendered ${flip} after you saved.` : ''
  if (!row || !row.stage) {
    if (row?.currency !== 'current') return null
    return { light: 'green', caution: false, title: `Not detectably stale: ${edited}, ${rendered}.${turnaround}`, timing: flip }
  }
  return {
    light: row.stage,
    caution: false,
    title: `${row.why}. This page: ${rendered}.${turnaround}`,
    timing: flip,
  }
}
