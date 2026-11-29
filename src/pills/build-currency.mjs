/**
 * Build currency for the document viewer — display only.
 *
 * Compares the revision the viewer rendered (the doc-version sentinel's
 * sourceRevision/acceptSeq, written by every successful build) against the
 * latest saved revision (GET /api/projects/:name's sourceRevision/acceptSeq,
 * from the same durable status the build routes already report). Nothing here
 * writes, polls the build queue, or starts anything: it names what is on
 * screen so "old pages shown as new" is impossible to miss.
 *
 * States (one tiny styling throughout; the flagged ones render red-little,
 * never a banner — this surface is for writing, not monitoring):
 *   current        rendered == saved
 *   building       equal but a build is running
 *   queued         equal but a build is waiting for a slot and has not started
 *   stale-building diverged while a build runs (a newer save is on its way)
 *   stale-queued   diverged while its build is waiting for a slot
 *   stale-dead     diverged with no build running (a save has no
 *                  following build, as far as display can tell)
 *   source-only    diverged because the latest save's build settled as
 *                  `not_required` — it rendered nothing, so these pages
 *                  remain the current ones for it
 *   failed         the newest revision's build settled as failed
 *   unbuilt        saves exist but nothing rendered yet
 *   unknown        neither side is known
 */

import { sharesMinute } from '../../shared/time-short.mjs'

/** @param {unknown} revision */
export function shortRevision(revision) {
  const value = revisionValue(revision)
  return value ? value.slice(0, 7) : null
}

function revisionValue(revision) {
  if (revision == null) return null
  const value = String(revision).trim()
  return value && value !== 'unknown' ? value : null
}

/**
 * The wheel's top row for a latest save that is not what the wheel shows: the
 * save's time and its short state. Without the save's time (a server that does
 * not send it) the row keeps naming the revision as it did.
 * @param {{ state: string, savedHash: string, savedTime?: string | null }} input
 */
export function wheelSaveEntryText({ state, savedHash, savedTime = null }) {
  if (state === 'superseded') return `${savedTime || savedHash} · superseded`
  const word = state === 'failed' ? 'failed'
    : state === 'stale-building' ? 'building'
      : state === 'stale-queued' ? 'queued'
        : null
  if (savedTime && word) return `${savedTime} · ${word}`
  return `${savedHash} · ${state === 'failed' ? 'build failed' : 'not built'}`
}

/**
 * The wheel's rows below the latest save: one per save whose build finished,
 * newest first, at that save's accept time, and opening the recorded version
 * that shows it. Null when the server does not send the saves, so the wheel
 * keeps listing recorded versions.
 * @param {unknown} builtSaves
 * @returns {Array<{ key: string, hash: string, timestamp: number }> | null}
 */
export function wheelBuiltRows(builtSaves) {
  if (!Array.isArray(builtSaves) || builtSaves.length === 0) return null
  const rows = builtSaves
    .map(save => ({ key: String(save?.sourceRevision ?? ''), hash: String(save?.shadowVersion ?? ''), timestamp: Date.parse(save?.acceptedAt) }))
    .filter(row => row.key && row.hash && Number.isFinite(row.timestamp))
  return rows.length ? rows : null
}

/**
 * Whether the wheel keeps the latest save's in-progress entry although the
 * displayed pages already are that save. The doc-version sentinel reports a
 * finished build before the re-read project record lists the save among its
 * built saves; until that row arrives the entry stays, so the wheel never
 * shows the previous save as the newest one.
 * @param {{ state: string, savedRevision?: string | null, builtRows?: Array<{ key: string }> | null }} input
 */
export function wheelHoldsSaveEntry({ state, savedRevision = null, builtRows = null }) {
  return state === 'current' && !!savedRevision && Array.isArray(builtRows) &&
    !builtRows.some(row => row.key === savedRevision)
}

/**
 * The times the wheel shows for its listed rows, top first: a row whose save
 * shares its minute with another listed row carries its seconds.
 * @param {number[]} timestamps
 * @param {(ts: number, options?: { seconds?: boolean }) => string} formatTime
 */
export function wheelRowTimes(timestamps, formatTime) {
  return sharesMinute(timestamps).map((seconds, i) => formatTime(timestamps[i], { seconds }))
}

/** @param {unknown} lastBuild @param {number} [now] */
export function buildAgeLabel(lastBuild, now = Date.now()) {
  if (!lastBuild) return 'never built'
  const t = Date.parse(lastBuild)
  if (Number.isNaN(t)) return 'built at unknown time'
  const ms = now - t
  if (ms < 0) return 'built just now'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `built ${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `built ${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `built ${h}h ago`
  return `built ${Math.floor(h / 24)}d ago`
}

function diverged(renderedRevision, renderedSeq, savedRevision, savedSeq) {
  const rendered = revisionValue(renderedRevision)
  const saved = revisionValue(savedRevision)
  if (rendered && saved) return rendered !== saved
  if (Number.isInteger(renderedSeq) && Number.isInteger(savedSeq)) {
    return renderedSeq !== savedSeq
  }
  // One side names a sequence and the other does not: that is a lag the
  // display can see, not a match it can claim.
  if (Number.isInteger(savedSeq) && !Number.isInteger(renderedSeq)) return true
  return false
}

/**
 * @param {object} [options]
 * @param {unknown} [options.renderedRevision]
 * @param {unknown} [options.renderedSeq]
 * @param {unknown} [options.savedRevision]
 * @param {unknown} [options.savedSeq]
 * @param {unknown} [options.status]
 * @param {boolean} [options.queued] the status is `building` but nothing has started
 * @param {unknown} [options.lastBuild]
 * @param {number} [options.now]
 */
export function describeBuildCurrency({
  renderedRevision = null,
  renderedSeq = null,
  savedRevision = null,
  savedSeq = null,
  status = null,
  queued = false,
  lastBuild = null,
  now = Date.now(),
} = {}) {
  const rendered = shortRevision(renderedRevision)
  const saved = shortRevision(savedRevision)
  const age = buildAgeLabel(lastBuild, now)
  const renderedName = rendered
    ? `rendered ${rendered}${Number.isInteger(renderedSeq) ? ` ·${renderedSeq}` : ''}`
    : 'rendered nothing yet'
  const savedName = saved
    ? `saved ${saved}${Number.isInteger(savedSeq) ? ` ·${savedSeq}` : ''}`
    : Number.isInteger(savedSeq)
      ? `saved ·${savedSeq}`
      : 'no save recorded'
  const base = `${renderedName} → ${savedName} · ${age}`

  if (status === 'superseded') {
    return {
      state: 'superseded',
      loud: true,
      label: `Build superseded · ${savedName}`,
      title: 'The build for this save was superseded.',
    }
  }
  if (status === 'error') {
    // NO RENDERED REVISION HERE, and it is not a layout change: the clause was
    // FALSE in this branch. `renderedRevision` comes from the Yjs sentinel, which
    // is written when the SHADOW COMMIT completes — source is versioned whether
    // or not a render succeeds, so on a failed build it names the revision that
    // just failed. Measured: the stamp read `rendered 4665d52` while the served
    // bytes came from `c8f805b`, and the same string also said `never built` of
    // `4665d52`, contradicting itself.
    //
    // In this branch the sentinel's revision can never be the displayed render,
    // because the displayed render is by definition an earlier success. So the
    // clause is dropped rather than replaced with a guess at which success it
    // was: "showing last success" already says what the reader is looking at,
    // and the one thing that was wrong was naming it.
    //
    // Which success it actually is lives per page, where it is knowable: a
    // book's chapters come from different builds, so no single revision is the
    // document's rendered one.
    return {
      state: 'failed',
      loud: true,
      label: `BUILD FAILED — showing last success · ${savedName} · ${age}`,
      title: 'The newest build failed, so these pages are the last success, not the current source.',
    }
  }
  if (!rendered && !Number.isInteger(renderedSeq)) {
    if (saved || Number.isInteger(savedSeq)) {
      return {
        state: 'unbuilt',
        loud: true,
        label: `NOTHING RENDERED — ${savedName} has no following build · ${age}`,
        title: 'Saves exist but no render does. Nothing on screen can be current.',
      }
    }
    return { state: 'unknown', loud: false, label: `build state unknown · ${age}`, title: 'Neither a render nor a save is recorded.' }
  }
  if (!saved && !Number.isInteger(savedSeq)) {
    return { state: 'unknown', loud: false, label: `${renderedName} · save state unknown · ${age}`, title: 'A render is on screen but no save is recorded.' }
  }
  if (diverged(renderedRevision, renderedSeq, savedRevision, savedSeq)) {
    if (status === 'building' && queued) {
      return {
        state: 'stale-queued',
        loud: false,
        label: `newer save queued, not started · ${base}`,
        title: 'These pages lag the latest save; a build for it is waiting its turn and has not started.',
      }
    }
    if (status === 'building') {
      // Normal transient: every edit passes through here. Grey, never red —
      // a red flash on every save would be monitoring noise, not signal.
      return {
        state: 'stale-building',
        loud: false,
        label: `newer save building · ${base}`,
        title: 'These pages lag the latest save; a build for it is running.',
      }
    }
    // `not_required` is a settled build outcome, not a missing one: the build
    // ran and replaced no output, so the save published source this document
    // does not render from. The previous revision's pages are the current ones
    // for it, and divergence here is expected. Display can tell the difference
    // because `buildStatus` arrives in the same project record as the saved
    // revision — without this branch a fully rendered document is called STALE
    // on the strength of a revision that was never going to produce a render.
    // Left to `stale-dead` when a build is queued, since the server also writes
    // a transient `not_required` before the aggregate settles.
    if (status === 'not_required' && !queued) {
      return {
        state: 'source-only',
        loud: false,
        label: `latest save produced no render · ${base}`,
        title: 'The latest save\u2019s build ran and rendered nothing, so these pages are the current ones for it.',
      }
    }
    return {
      state: 'stale-dead',
      loud: true,
      label: `STALE — save has no following build · ${base}`,
      title: 'These pages lag the latest save and no build is running, as far as display can tell.',
    }
  }
  if (status === 'building' && queued) {
    return {
      state: 'queued',
      loud: false,
      label: `queued, not started · ${base}`,
      title: 'A build is waiting its turn; these pages are the previous render until it runs and lands.',
    }
  }
  if (status === 'building') {
    return {
      state: 'building',
      loud: false,
      label: `building… · ${base}`,
      title: 'A build is running; these pages are the previous render until it lands.',
    }
  }
  return {
    state: 'current',
    loud: false,
    label: `${base}`,
    title: 'The render on screen matches the latest save.',
  }
}
