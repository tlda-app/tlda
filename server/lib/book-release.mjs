/**
 * Which book members have gone out, by the course's own rule.
 *
 * Readiness is a property of the document, not of the calendar. Skip,
 * 2026-09-15: "let's have the index only link shit that has gone out." The
 * course's `bin/generate-index.py` says it in its `document_ready`: a document
 * is ready when its own front matter carries `ready:` with one of
 * `READY_VALUES`. Absent means not ready — nothing is released by omission —
 * and the schedule says when a session happens and nothing else. The date
 * proxy this module used to port (a session on or before today links) was
 * replaced in the course; reviving it here would put the book view and the
 * generated index at odds about what a student may open.
 *
 * Two parts, both read from the course's files at the revision being viewed:
 *
 * - the rule's accepted values, `READY_VALUES`, parsed out of the course's own
 *   `bin/generate-index.py` rather than copied here, so a change to what counts
 *   as ready is a change to that one file;
 * - each member's own front matter, the same text `document_ready` reads.
 *
 * Structure follows its own logic and is unchanged: index.qmd is always
 * released (it IS the book root), a part is released exactly when it heads a
 * released member, and references.qmd is always released (back-matter with no
 * readiness semantics — a judgment call, kept from before).
 *
 * The posture is closed. A rule that cannot be read releases nothing, and the
 * caller says why; it never falls back to showing everything.
 */

// Mirror of generate-index.py READY_LINE, searched in the front matter only.
const READY_LINE = /^ready\s*:\s*(\S+)/m

/**
 * The accepted `ready:` values, from the course's own generate-index.py.
 * Throws, naming what is wrong, when the file does not declare them: the
 * rule cannot be read, and the caller must not guess a default.
 */
export function readReleaseRule(generateIndexPy) {
  const text = String(generateIndexPy || '')
  if (!text.trim()) throw new Error('bin/generate-index.py is empty, so the course release rule cannot be read')
  if (!/^READY_LINE\s*=\s*re\.compile\(/m.test(text)) {
    throw new Error('bin/generate-index.py does not declare READY_LINE, so the course release rule cannot be read')
  }
  const declared = /^READY_VALUES\s*=\s*\{([^}]*)\}/m.exec(text)
  if (!declared) throw new Error('bin/generate-index.py does not declare READY_VALUES, so the course release rule cannot be read')
  const values = [...declared[1].matchAll(/(["'])(.*?)\1/g)].map(match => match[2].toLowerCase())
  if (values.length === 0) throw new Error('bin/generate-index.py declares no READY_VALUES, so nothing could ever be ready')
  return { values: new Set(values) }
}

/**
 * Whether a document's own front matter marks it ready. Port of
 * `document_ready`: no front matter, an unterminated block, no `ready:` line or
 * a value outside the rule all read as not ready.
 */
export function documentReady(text, rule) {
  if (typeof text !== 'string' || !text.startsWith('---')) return false
  const end = text.indexOf('\n---', 3)
  if (end === -1) return false
  const match = READY_LINE.exec(text.slice(3, end))
  if (!match) return false
  return rule.values.has(match[1].trim().replace(/^["']+|["']+$/g, '').toLowerCase())
}

/**
 * Per-member released flags for ordered manifest items.
 *
 * Data members (chapters, homework, exams) are released exactly when they are
 * in `releasedSet`, the items whose own document is ready. Structure follows:
 * index.qmd always, a part exactly when it heads a released member,
 * references.qmd always.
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
