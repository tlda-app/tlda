// Deck lint flags: which `lint_card` findings the authoring deck shows, and the
// `lint_exception` message that calls one off (docs/deck-lint-flags.md §2–3).
//
// Both are ordinary fleet chat messages. The grammar bot sends the card to the
// agent whose edit was built; the reviewer's exception goes to that same agent.
// Nothing here is stored anywhere but in those messages.

/** The grammar bot's slide key: the same slug, so keys compare across the wire. */
export function slugifySlideKey(title, slideIndex) {
  if (typeof title === 'string' && title.trim()) {
    const slug = title
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (slug) return slug
  }
  return Number.isInteger(slideIndex) && slideIndex > 0 ? `slide-${slideIndex}` : 'deck'
}

/** A fleet row's metadata, which history rows carry as a JSON string. */
export function metadataOf(event) {
  let meta = event?.metadata
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta) } catch { meta = null }
  }
  return meta && typeof meta === 'object' ? meta : null
}

function timestampOf(event) {
  const t = event?.timestamp
  const n = typeof t === 'number' ? t : Date.parse(t)
  return Number.isFinite(n) ? n : 0
}

function recipientOf(event) {
  return event?.recipients?.[0] || event?.to_id || event?.to || null
}

function senderOf(event) {
  return event?.from_id || event?.from || null
}

function positiveInt(value) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : null
}

/** Build hashes are compared on their 7-character prefix, the form cards carry. */
export function sameBuild(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  return a.slice(0, 7).toLowerCase() === b.slice(0, 7).toLowerCase()
}

function exceptionKeys(project, { slideKey, slideNumber, rule }) {
  const keys = []
  if (slideKey) keys.push(`${project}::key:${slideKey}::${rule}`)
  else if (slideNumber) keys.push(`${project}::num:${slideNumber}::${rule}`)
  return keys
}

/**
 * The flags the deck shows for `project` at build `buildHash`.
 *
 * Only the card for the build on screen is active: a card for an older build
 * is superseded, including when the newer build was clean and so produced no
 * card at all. With no known build, nothing is shown — a card cannot be placed
 * against a build nobody can name.
 *
 * Exceptions are the reviewer's `lint_exception` messages. One with a slideKey
 * matches only that key; one without matches by slide number, as the grammar
 * bot matches them. `ownerId`, when given, is the only sender whose exceptions
 * count, which is also the bot's rule.
 *
 * @param {{events?: object[], project?: string, buildHash?: string|null, ownerId?: string|null, dismissed?: string[]}} [options]
 * @returns {Array<Record<string, any>>}
 */
export function activeDeckLintFlags({ events = [], project, buildHash, ownerId = null, dismissed = [] } = {}) {
  if (!project || !buildHash) return []
  const excepted = new Set(dismissed)
  let card = null
  for (const event of events) {
    const meta = metadataOf(event)
    if (!meta || (meta.project || meta.name) !== project || meta.linter !== 'slides') continue
    if (meta.type === 'lint_exception') {
      if (ownerId && senderOf(event) !== ownerId) continue
      if (typeof meta.rule !== 'string' || !meta.rule) continue
      for (const key of exceptionKeys(project, {
        slideKey: meta.slideKey || null,
        slideNumber: positiveInt(meta.slideNumber ?? meta.slideIndex),
        rule: meta.rule,
      })) excepted.add(key)
      continue
    }
    if (meta.type !== 'lint_card') continue
    if (!sameBuild(meta.hash || meta.buildHash, buildHash)) continue
    if (!card || timestampOf(event) > timestampOf(card.event)) card = { event, meta }
  }
  if (!card || !Array.isArray(card.meta.flags)) return []
  const cardId = card.event.id ?? card.event.event_id ?? null
  const recipient = recipientOf(card.event)
  // The name the card was addressed under, as the server resolved it for the row.
  const recipientName = card.event.toNames?.[0] || card.event.toLabels?.[0] || null
  const out = []
  for (const flag of card.meta.flags) {
    if (!flag || typeof flag.rule !== 'string') continue
    const slideNumber = positiveInt(flag.slideNumber ?? flag.slideIndex)
    const slideKey = flag.slideKey || null
    const byKey = slideKey ? `${project}::key:${slideKey}::${flag.rule}` : null
    const byNum = slideNumber ? `${project}::num:${slideNumber}::${flag.rule}` : null
    if ((byKey && excepted.has(byKey)) || (byNum && excepted.has(byNum))) continue
    out.push({
      ...flag,
      slideKey,
      slideNumber,
      project,
      lintCardId: cardId,
      recipient,
      recipientName,
      buildHash: card.meta.hash || card.meta.buildHash || null,
    })
  }
  return out
}

/** The local key under which a dismissed flag stays hidden until its echo arrives. */
export function flagDismissKey(flag) {
  return exceptionKeys(flag.project, flag)[0] || null
}

/**
 * Flags placed on a deck's slides. A flag goes to the slide whose title gives
 * its key; a key no slide in the deck carries falls back to the flag's slide
 * number, so an untitled or renamed slide is still found.
 *
 * @param {Array<{index: number, title?: string}>} rects deck layout rects, `index` 0-based
 * @param {Array<Record<string, any>>} flags
 * @returns {Map<number, Array<Record<string, any>>>} rect index -> flags
 */
export function placeFlagsOnSlides(flags, rects) {
  const byKey = new Map()
  for (const rect of rects || []) {
    const key = slugifySlideKey(rect.title, rect.index + 1)
    if (!byKey.has(key)) byKey.set(key, rect.index)
  }
  const placed = new Map()
  for (const flag of flags || []) {
    let index = flag.slideKey ? byKey.get(flag.slideKey) : undefined
    if (index === undefined && flag.slideNumber) {
      const rect = (rects || []).find(r => r.index + 1 === flag.slideNumber)
      if (rect) index = rect.index
    }
    if (index === undefined) continue
    if (!placed.has(index)) placed.set(index, [])
    placed.get(index).push(flag)
  }
  return placed
}

/** The deck rect holding a canvas point given in the shape's own coordinates. */
export function slideAtPoint(rects, point) {
  for (const rect of rects || []) {
    if (point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height) {
      return rect.index
    }
  }
  return null
}

/** The `lint_exception` chat for a flag (docs/deck-lint-flags.md §2.3). */
export function lintExceptionMessage(flag) {
  const slide = `Slide ${flag.slideNumber ?? '?'}${flag.title ? ` ("${flag.title}")` : ''}`
  const card = flag.lintCardId != null ? ` (lint card ${flag.lintCardId})` : ''
  const text = `The reviewer marked an exception for \`${flag.rule}\` on ${slide} in \`${flag.project}\`${card} — leave this as is.`
  const metadata = {
    type: 'lint_exception',
    linter: 'slides',
    project: flag.project,
    slideKey: flag.slideKey,
    slideNumber: flag.slideNumber,
    title: flag.title ?? null,
    rule: flag.rule,
  }
  if (Number.isSafeInteger(flag.lintCardId) && flag.lintCardId > 0) {
    metadata.lintCardId = flag.lintCardId
    metadata.reply_to = flag.lintCardId
  }
  return { to: flag.recipient, text, metadata }
}

/**
 * Whether this page is a surface that shows lint flags: the authoring
 * workspace, never the classroom, a `?preview=1` read-only view, or an export.
 */
export function lintFlagsSurfaceAllowed({ search = '', classroom = false, exporting = false } = {}) {
  if (classroom || exporting) return false
  return new URLSearchParams(search).get('preview') !== '1'
}

const SEVERITY_HUE = { forbidden: '#d97706', default: '#64748b' }

/**
 * The 6px dot and hover summary for a flagged slide in `SlidesNavigator`
 * (docs/deck-lint-flags.md §3.2): `#d97706` amber when any flag is
 * `forbidden`, `#64748b` slate otherwise, with rule name(s) and summary.
 */
export function slideLintIndicator(flags) {
  if (!Array.isArray(flags) || flags.length === 0) return null
  const severity = flags.some(f => f?.severity === 'forbidden') ? 'forbidden' : 'discouraged'
  const color = severity === 'forbidden' ? SEVERITY_HUE.forbidden : SEVERITY_HUE.default
  const tooltip = flags
    .map(f => (f?.summary ? `${f.rule}: ${f.summary}` : String(f?.rule || '')))
    .filter(Boolean)
    .join('\n')
  return { severity, color, tooltip }
}

/**
 * A flag pill's colors, drawn from the canvas theme rather than fixed white:
 * the pill is the canvas background, slightly translucent, and its text is the
 * severity hue pulled toward the theme's bright text so it reads on a dark or a
 * light canvas. The border keeps the plain hue.
 */
export function deckLintPillPalette(severity) {
  const hue = severity === 'forbidden' ? SEVERITY_HUE.forbidden : SEVERITY_HUE.default
  return {
    border: hue,
    color: `color-mix(in srgb, ${hue} 55%, var(--text-bright, var(--tl-color-text, #000000)))`,
    background: 'color-mix(in srgb, var(--tlda-canvas-background, var(--tl-color-background, #ffffff)) 85%, transparent)',
  }
}

/**
 * The timestamp of the newest row a subscription holds that the server stored
 * (it has a numeric id). A reconnect after a server restart asks only for rows
 * after it; null asks for the full window.
 */
export function newestHeldRowTimestamp(rows) {
  let newest = null
  for (const row of rows || []) {
    const id = row?.id ?? row?.event_id
    if (!Number.isSafeInteger(id) || typeof row.timestamp !== 'string') continue
    if (!newest || row.timestamp > newest) newest = row.timestamp
  }
  return newest
}
