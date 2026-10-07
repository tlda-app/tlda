/**
 * htmlHighlightSpan.mjs — pure span-resolution helpers for HTML/markdown highlights.
 *
 * The TeX highlighter resolves a stroke to exact source columns (hlStart/hlEnd)
 * through synctex records plus a tspan ranker, and the annotation display renders
 * the marked span bracketed inline in its surrounding context. The markdown path
 * had no equivalent: it stored the whole enclosing block as the highlight, so the
 * annotation showed the paragraph instead of the span.
 *
 * These helpers are the markdown equivalent of the column half of that pipeline:
 * given a rendered line and the marked span (as text, or as per-character stroke
 * hits), they produce the { hlStart, hlEnd } columns into the full line content.
 * The DOM glue (collecting hits from character rects) lives in
 * src/htmlSelection.ts; everything here is DOM-free so node:test can cover it.
 */

/**
 * Collapse whitespace exactly the way rendered element text is normalized
 * (see textFromElement in src/htmlSelection.ts): runs → single space, trimmed.
 * Returns the normalized text plus, for each normalized char, the raw index it
 * came from (a collapsed run attributes to its first raw char).
 */
export function normalizeWithMap(raw) {
  const text = String(raw ?? '')
  let out = ''
  const rawIndexOf = []
  let i = 0
  const n = text.length
  while (i < n && /\s/.test(text[i])) i += 1 // leading trim
  while (i < n) {
    if (/\s/.test(text[i])) {
      let j = i
      while (j < n && /\s/.test(text[j])) j += 1
      if (j < n) {
        out += ' '
        rawIndexOf.push(i)
      }
      i = j // trailing run emits nothing (trim)
    } else {
      out += text[i]
      rawIndexOf.push(i)
      i += 1
    }
  }
  return { text: out, rawIndexOf }
}

/** Normalize a span the same way, for comparison against normalized lines. */
function normalizeSpan(span) {
  return String(span ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Locate a marked span (e.g. a DOM text-selection string) inside a rendered
 * line. Returns { hlStart, hlEnd, occurrences } — columns into lineText — or
 * null when the span is not found, in which case the caller keeps the
 * whole-line behavior. occurrences > 1 means the span repeats in the line, so
 * the column is a co-nomination the display should flag rather than read as
 * exact (mirrors the TeX ranker's ambiguity contract).
 */
export function locateSpanInLine(lineText, spanText) {
  const line = String(lineText ?? '')
  const span = normalizeSpan(spanText)
  if (!line || !span) return null
  let first = -1
  let occurrences = 0
  let from = 0
  for (;;) {
    const idx = line.indexOf(span, from)
    if (idx < 0) break
    if (first < 0) first = idx
    occurrences += 1
    from = idx + 1
    if (from >= line.length) break
  }
  if (first < 0) return null
  return { hlStart: first, hlEnd: first + span.length, occurrences }
}

/**
 * Map per-character stroke hits to columns of the full line content.
 *
 * @param {string} rawText - concatenated raw text-node contents of the element.
 * @param {boolean[]} hitFlags - per raw char: does the highlight stroke cover it.
 * @returns {{ content, hlStart, hlEnd, span }} — content is always the full
 *   normalized line (the context); hlStart/hlEnd/span are null when no char
 *   was hit, in which case the caller keeps the whole-line behavior.
 */
export function spanFromCharHits(rawText, hitFlags) {
  const { text: content, rawIndexOf } = normalizeWithMap(rawText)
  const hits = new Set()
  for (let k = 0; k < rawIndexOf.length; k += 1) {
    if (hitFlags[rawIndexOf[k]]) hits.add(k)
  }
  if (hits.size === 0) return { content, hlStart: null, hlEnd: null, span: null }
  let first = Infinity
  let last = -Infinity
  for (const k of hits) {
    if (k < first) first = k
    if (k > last) last = k
  }
  return { content, hlStart: first, hlEnd: last + 1, span: content.slice(first, last + 1) }
}
