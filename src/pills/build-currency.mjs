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

/** The latest-save row in the version wheel; history entries remain builds.
 * @param {Parameters<typeof describeBuildCurrency>[0] & {
 *   reason?: string | null, reasonCode?: string | null,
 *   diagnostics?: { sourceRevision: string | null, acceptSeq: number | null, errorsJson: string } | null
 * }} options
 */
export function describeVersionEntry(options = {}) {
  const { status, reason, reasonCode, diagnostics, savedRevision, savedSeq } = options
  if (!revisionValue(savedRevision) && !Number.isInteger(savedSeq)) return null
  const verdict = describeBuildCurrency(options)
  let detail = typeof reason === 'string' ? reason.trim() : ''
  // A retry can have the same revision but a different attempt. Both must
  // match before a compiler diagnostic can explain this save's outcome.
  if (status === 'error' && savedRevision && diagnostics?.sourceRevision === savedRevision
    && Number.isInteger(savedSeq) && diagnostics.acceptSeq === savedSeq) {
    try {
      const errors = JSON.parse(diagnostics.errorsJson)
      const first = Array.isArray(errors) ? errors[0] : null
      const message = typeof first === 'string' ? first : first?.message
      if (typeof message === 'string' && message.trim()) detail = message.trim()
    } catch { /* The recorded outcome still explains a malformed diagnostic. */ }
  }
  const line = detail.split(/\r?\n/)[0]
  let label
  let red = true
  if (status === 'error') label = `failed: ${line || 'no error detail recorded'}`
  else if (status === 'partial') label = `some documents failed${line ? `: ${line}` : ''}`
  else if (status === 'superseded') {
    red = false
    label = reasonCode === 'needs-rebase' ? 'stopped: revision is behind the project head'
      : reasonCode === 'superseded' ? 'superseded by a newer save'
        : `superseded${line ? `: ${line}` : ''}`
  } else if (status === 'cancelled') label = `stopped: ${line || 'no reason recorded'}`
  else if (status === 'unresolved' || status === 'unknown') label = 'build state unavailable'
  else if (status === 'building') {
    red = false
    label = options.queued ? 'queued' : 'building…'
  } else if (status === 'success' && verdict.loud) {
    label = 'built, not yet showing here'
    detail = 'The latest save has a recorded build, but this viewer has not received that version.'
  } else if (verdict.loud) label = 'no build recorded'
  else return null
  return { text: `latest save · ${label}`, title: detail || verdict.label, red }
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
