/**
 * Which book members have gone out, from the course schedule.
 *
 * Skip's rule (build-site.py:44-46): a session that has happened or is
 * happening today links into the book; a future one is text. The schedule
 * lives in exactly one place — SCHEDULE_DATES + SCHEDULE_CONTENT in the
 * course's bin/generate-index.py — and this module ports its reading:
 * selected_payload (generate-index.py:182-185), session_date (:171-179),
 * and the link→source mapping of rolling_book_spec (:196-215).
 *
 * Deliberate deviation from rolling_book_spec: that function sweeps the
 * WHOLE rendered index page, so a chapter linked from page prose counts as
 * released. The release question here is what the schedule sessions name —
 * page prose is content, not a release signal — so only session payloads
 * are read. (The programming reference is prose-linked and unscheduled;
 * sweeping the page would release it. It stays unreleased.)
 *
 * Sessions and manifest items meet as `.qmd` source paths: schedule links
 * spelled `.html` resolve to sources exactly as rolling_book_spec does
 * (`-solutions.html` → `.solutions.qmd`, else `.html` → `.qmd`).
 *
 * The rule covers schedulable content (chapters, homework, exams). Structure
 * follows its own logic: index.qmd is always released (it IS the book root;
 * rolling_book_spec seeds documents with the page name), a part is released
 * exactly when it heads a released member, and references.qmd is always
 * released — back-matter with no date semantics, and hiding the bibliography
 * of a rolling book gains nothing. That last one is a judgment call, flagged
 * as such; everything else is the schedule.
 *
 * Failure posture mirrors readQuartoConfigAtRevision: absence is a valid
 * answer (no schedule → no filtering), corruption is an error. All parse
 * failures throw, refusing in his own "refusing rolling …" voice, and the
 * caller fail-opens to keep-all with a visible error entry. A filter that
 * cannot read the schedule must never hide his taught chapters.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// `Th Aug 27`, or a range like `Dec 10-19` for an exam window. A range is the
// session's start: the window has begun once its first day has.
// Mirror of DATE_CELL (build-site.py:53-55).
const DATE_CELL = /^(?:(?<weekday>M|T|W|Th|F|Sa|Su)\s+)?(?<month>[A-Z][a-z]{2})\s+(?<day>\d+)(?:\s*[-–—]\s*\d+)?$/

// Absolute targets are never course members.
// Mirror of generate-index.py:198.
const ABSOLUTE_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i

function fail(what) {
  throw new Error(`refusing rolling release: ${what}`)
}

/**
 * The balanced `[...]` value assigned to NAME, string-aware. Returns the
 * inner text (without the outer brackets).
 */
function bracketValue(text, name) {
  const head = text.indexOf(`${name} = [`)
  if (head < 0) fail(`${name} assignment not found`)
  let i = text.indexOf('[', head)
  let depth = 0
  let quote = null
  let escape = false
  const start = i
  for (; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '[') depth++
    else if (ch === ']') {
      depth--
      if (depth === 0) return text.slice(start + 1, i)
    }
  }
  fail(`${name} list never closes`)
}

/** Decode backslash escapes the way Python string literals do. */
function decodeEscapes(raw) {
  const simple = { '\\': '\\', "'": "'", '"': '"', n: '\n', t: '\t', r: '\r' }
  return raw.replace(/\\(.)/gs, (match, ch) => (ch in simple ? simple[ch] : match))
}

/** All single- or double-quoted strings in order. Strict: stray text fails. */
function stringList(inner, name) {
  const out = []
  let i = 0
  const skipGap = () => {
    while (i < inner.length && /[\s,]/.test(inner[i])) i++
  }
  skipGap()
  while (i < inner.length) {
    const quote = inner[i]
    if (quote !== "'" && quote !== '"') fail(`${name} holds a non-string entry`)
    let raw = ''
    let escape = false
    i++
    for (; i < inner.length; i++) {
      const ch = inner[i]
      if (escape) { raw += '\\' + ch; escape = false; continue }
      if (ch === '\\') { escape = true; continue }
      if (ch === quote) break
      raw += ch
    }
    if (i >= inner.length) fail(`${name} holds an unterminated string`)
    i++
    out.push(decodeEscapes(raw))
    skipGap()
  }
  if (out.length === 0) fail(`${name} is empty`)
  return out
}

/**
 * Top-level `(...)` groups, each exactly two strings. Strict: anything else
 * fails rather than parses halfway.
 */
function tupleList(inner, name) {
  const groups = []
  let i = 0
  const skipGap = () => {
    while (i < inner.length && /[\s,]/.test(inner[i])) i++
  }
  skipGap()
  while (i < inner.length) {
    if (inner[i] !== '(') fail(`${name} holds a non-tuple entry`)
    let depth = 0
    let quote = null
    let escape = false
    const start = i
    for (; i < inner.length; i++) {
      const ch = inner[i]
      if (quote) {
        if (escape) escape = false
        else if (ch === '\\') escape = true
        else if (ch === quote) quote = null
        continue
      }
      if (ch === "'" || ch === '"') quote = ch
      else if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth === 0) break
      }
    }
    if (i >= inner.length) fail(`${name} holds an unterminated tuple`)
    const body = inner.slice(start + 1, i)
    i++
    const parts = stringList(body, name)
    if (parts.length !== 2) fail(`${name} holds a tuple of ${parts.length}, need (kind, payload)`)
    groups.push({ kind: parts[0], payload: parts[1] })
    skipGap()
  }
  if (groups.length === 0) fail(`${name} is empty`)
  return groups
}

/**
 * SCHEDULE_DATES + SCHEDULE_CONTENT from generate-index.py bytes.
 * Returns { dates, entries } with entries as [{ kind, payload }].
 */
export function parseScheduleData(pyText) {
  const dates = stringList(bracketValue(pyText, 'SCHEDULE_DATES'), 'SCHEDULE_DATES')
  const entries = tupleList(bracketValue(pyText, 'SCHEDULE_CONTENT'), 'SCHEDULE_CONTENT')
  for (const entry of entries) {
    if (!['section', 'note', 'session'].includes(entry.kind)) {
      fail(`unknown entry kind ${JSON.stringify(entry.kind)}`)
    }
  }
  return { dates, entries }
}

/** The term year, from the index document's own subtitle. */
export function scheduleYear(indexText) {
  const match = /^(?:subtitle:).*?(\d{4})/m.exec(indexText || '')
  if (!match) fail('index subtitle has no term year')
  return Number(match[1])
}

/** A date cell as ISO `YYYY-MM-DD`. Mirror of session_date. */
export function sessionDateIso(label, year) {
  const match = DATE_CELL.exec(String(label || '').trim())
  if (!match) fail(`unreadable meeting date ${JSON.stringify(label)}`)
  const month = MONTHS.indexOf(match.groups.month) + 1
  if (month === 0) fail(`unreadable month ${JSON.stringify(match.groups.month)}`)
  // Aug-Dec is the fall term; a Jan-May row belongs to the spring after.
  const y = month >= 8 ? year : year + 1
  return `${y}-${String(month).padStart(2, '0')}-${String(match.groups.day).padStart(2, '0')}`
}

/** Today on his clock. The schedule rule evaluates live, never frozen. */
export function scheduleToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date())
}

/** Non-image markdown link targets in a payload. */
function payloadLinkTargets(payload) {
  const targets = []
  for (const match of String(payload).matchAll(/(?<!!)\[[^\]]+\]\(([^)]+)\)/g)) {
    targets.push(match[1])
  }
  return targets
}

/**
 * A link target as a `.qmd` source path, or null when it names no source.
 * Mirror of generate-index.py:196-215 (fragment/query strip, absolute skip,
 * `.html` → `.qmd` mapping).
 */
export function linkTargetSource(target) {
  const bare = String(target).split('#', 1)[0].split('?', 1)[0]
  if (!bare || ABSOLUTE_TARGET.test(bare)) return null
  let source = bare
  if (source.endsWith('-solutions.html')) {
    source = source.slice(0, -'-solutions.html'.length) + '.solutions.qmd'
  } else if (source.endsWith('.html')) {
    source = source.slice(0, -'.html'.length) + '.qmd'
  }
  return source.endsWith('.qmd') ? source : null
}

/**
 * The `.qmd` sources named by sessions on or before today.
 * Mirror of the date rule in render_region/selected_payload: meeting <=
 * today keeps its links (today included), later meetings lose them.
 */
export function releasedSources({ dates, entries, year, today }) {
  const sessions = entries.filter(entry => entry.kind === 'session').map(entry => entry.payload)
  if (sessions.length !== dates.length) {
    fail(`${sessions.length} session entries but ${dates.length} meeting dates`)
  }
  const released = new Set()
  sessions.forEach((payload, index) => {
    if (sessionDateIso(dates[index], year) > today) return
    for (const target of payloadLinkTargets(payload)) {
      const source = linkTargetSource(target)
      if (source) released.add(source)
    }
  })
  return released
}

/**
 * Per-member released flags for ordered manifest items.
 *
 * Data members (chapters, homework, exams) are released exactly when the
 * schedule names them through today. Structure follows: index.qmd always
 * (the book root, mirroring rolling_book_spec seeding documents with the
 * page name), a part exactly when it heads a released member, references.qmd
 * always (back-matter judgment — see the module note).
 *
 * Returns Map<item, boolean>.
 */
export function annotateReleased(items, levels, releasedSet) {
  const flags = new Map()
  for (const item of items) {
    if (item === 'index.qmd' || item === 'references.qmd') {
      flags.set(item, true)
    } else if ((levels.get(item) || 'chapter') === 'part') {
      flags.set(item, false)
    } else {
      flags.set(item, releasedSet.has(item))
    }
  }
  // A part is released exactly when it heads a released DATA member: walk
  // in manifest order, remembering the open part. Structural members never
  // release a part — references.qmd sits after the last part and would
  // otherwise keep it.
  let openPart = null
  for (const item of items) {
    if ((levels.get(item) || 'chapter') === 'part') {
      openPart = item
      continue
    }
    if (item === 'index.qmd' || item === 'references.qmd') continue
    if (openPart && flags.get(item)) flags.set(openPart, true)
  }
  return flags
}
