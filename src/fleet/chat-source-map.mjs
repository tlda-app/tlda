/**
 * From a selection in a rendered chat message back to the markdown it came from.
 *
 * The message's text is markdown, and what the reader selects is its rendering:
 * `**x**` shows as x, `$x^2$` as typeset math, a fenced block as highlighted
 * code. Yanking a selection means handing back the source behind it, so this
 * maps a DOM range in a message body to a span of the message text.
 *
 * Two kinds of rendered content:
 *
 * - ATOMS — math, code blocks, chips: rendered from a piece of source that the
 *   renderer records on the element as `data-md-src` (and, for math,
 *   `data-md-core`, the TeX alone). An atom is all or nothing: a selection that
 *   touches it takes its whole source.
 * - TEXT — everything marked renders as text. A text run is found in the
 *   source verbatim, in reading order, so a selection inside it maps to the
 *   exact characters behind it.
 *
 * WHEN IN DOUBT, TAKE MORE. Content that cannot be found in the source widens
 * the span to its known neighbours rather than narrowing it, and a selection
 * that starts or ends at the edge of formatting takes the formatting's syntax
 * with it, so `**bold**` and `[a link](url)` come back whole.
 */

/** Characters of inline markdown syntax that sit directly around formatted text. */
const INLINE_MARKUP = new Set(['*', '_', '~', '`'])

/** Inline elements whose syntax surrounds their text in the source. */
const FORMATTING = new Set(['STRONG', 'EM', 'B', 'I', 'CODE', 'DEL', 'S', 'A'])

/** A line's leading block markup: list markers, headings, quotes. */
const LINE_PREFIX = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|#{1,6}[ \t]+|>[ \t]?)*$/

function isAtom(node) {
  return node.nodeType === 1 && node.hasAttribute('data-md-src')
}

/**
 * Widen [start, end) over the delimiters of a math atom found by its TeX
 * alone. The chat normalizes `\[…\]` and `\(…\)` to dollars before rendering,
 * so the source may carry either.
 */
function expandMathDelimiters(source, start, end) {
  const before = source.slice(Math.max(0, start - 3), start)
  const after = source.slice(end, end + 3)
  const opener = before.match(/(\$\$|\$|\\\\\[|\\\[|\\\\\(|\\\()$/)
  const closer = after.match(/^(\$\$|\$|\\\\\]|\\\]|\\\\\)|\\\))/)
  return [start - (opener ? opener[0].length : 0), end + (closer ? closer[0].length : 0)]
}

/**
 * The message's rendered content in reading order, each piece placed in the
 * source where it can be. A piece that cannot be placed has `start: null`.
 */
export function sourceSegments(body, source) {
  const doc = body.ownerDocument
  const segments = []
  let cursor = 0
  const walker = doc.createTreeWalker(body, 1 | 4, {
    acceptNode(node) {
      // Nothing under an atom or a <template> is content in its own right.
      for (let p = node.parentNode; p && p !== body; p = p.parentNode) {
        if (isAtom(p) || p.nodeName === 'TEMPLATE') return 2 // FILTER_REJECT
      }
      if (node.nodeName === 'TEMPLATE') return 2
      return 1
    },
  })
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === 1) {
      if (!isAtom(node)) continue
      const full = node.getAttribute('data-md-src') || ''
      let at = full ? source.indexOf(full, cursor) : -1
      let span = at >= 0 ? [at, at + full.length] : null
      if (!span) {
        const core = node.getAttribute('data-md-core')
        const coreAt = core ? source.indexOf(core, cursor) : -1
        if (coreAt >= 0) span = expandMathDelimiters(source, coreAt, coreAt + core.length)
      }
      if (span) cursor = span[1]
      segments.push({ node, kind: 'atom', start: span ? span[0] : null, end: span ? span[1] : null })
      continue
    }
    const text = node.data
    if (!text.trim()) {
      segments.push({ node, kind: 'text', start: null, end: null, blank: true })
      continue
    }
    let at = source.indexOf(text, cursor)
    let lead = 0
    if (at < 0) {
      // A run whose surrounding whitespace the renderer changed.
      const trimmed = text.trim()
      lead = text.indexOf(trimmed)
      const t = source.indexOf(trimmed, cursor)
      if (t >= 0) at = t - lead
    }
    if (at >= 0) {
      segments.push({ node, kind: 'text', start: at, end: at + text.length })
      cursor = at + text.length
    } else {
      segments.push({ node, kind: 'text', start: null, end: null })
    }
  }
  return segments
}

function previousKnownEnd(segments, i) {
  for (let j = i - 1; j >= 0; j--) if (segments[j].start != null) return segments[j].end
  return 0
}

function nextKnownStart(segments, i, length) {
  for (let j = i + 1; j < segments.length; j++) if (segments[j].start != null) return segments[j].start
  return length
}

const FOLLOWING = 4
const PRECEDING = 2

/** Whether `node` is `ref`, inside it, or after it in document order. */
function atOrAfter(node, ref) {
  return node === ref || ref.contains(node) || !!(ref.compareDocumentPosition(node) & FOLLOWING)
}

/** Whether `node` is `ref`, inside it, or before it in document order. */
function atOrBefore(node, ref) {
  return node === ref || ref.contains(node) || !!(ref.compareDocumentPosition(node) & PRECEDING)
}

/**
 * The segment a DOM point falls in. `inside` is true when the point is within
 * that segment's own node; otherwise the point sits between nodes and the
 * segment is the first one after it (start) or the last one before it (end).
 */
function segmentIndexForPoint(segments, container, offset, side) {
  const own = segments.findIndex(s => s.node === container || (s.kind === 'atom' && s.node.contains(container)))
  if (own >= 0) return { index: own, inside: true }
  if (side === 'start') {
    const ref = container.childNodes[offset]
    const index = ref
      ? segments.findIndex(s => atOrAfter(s.node, ref))
      : segments.findIndex(s => !container.contains(s.node) && (container.compareDocumentPosition(s.node) & FOLLOWING))
    return { index: index < 0 ? segments.length : index, inside: false }
  }
  const ref = offset > 0 ? container.childNodes[offset - 1] : null
  for (let i = segments.length - 1; i >= 0; i--) {
    const node = segments[i].node
    const before = ref
      ? atOrBefore(node, ref)
      : !container.contains(node) && !!(container.compareDocumentPosition(node) & PRECEDING)
    if (before) return { index: i, inside: false }
  }
  return { index: -1, inside: false }
}

/** Whether a text point is the first (or last) character of a formatting element. */
function formattingEdge(node, offset, side, body) {
  if (node.nodeType !== 3) return null
  if (side === 'start' ? offset !== 0 : offset !== node.data.length) return null
  let outermost = null
  for (let el = node.parentNode; el && el !== body; el = el.parentNode) {
    if (!FORMATTING.has(el.nodeName)) continue
    const walker = el.ownerDocument.createTreeWalker(el, 4)
    let first = null
    let last = null
    // Empty text nodes are not content: wrapping a mark in a run leaves them
    // either side of it, and one would otherwise pass for the run's edge.
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      if (!t.data.length) continue
      if (!first) first = t
      last = t
    }
    if ((side === 'start' ? first : last) !== node) break
    outermost = el
  }
  return outermost
}

function sourcePoint(segments, source, container, offset, side) {
  const { index, inside } = segmentIndexForPoint(segments, container, offset, side)
  const seg = segments[index]
  if (!seg) return side === 'start' ? 0 : source.length
  if (seg.start == null) {
    // Unplaced content: take everything between its placed neighbours.
    return side === 'start' ? previousKnownEnd(segments, index) : nextKnownStart(segments, index, source.length)
  }
  if (seg.kind === 'atom' || !inside) return side === 'start' ? seg.start : seg.end
  return seg.start + Math.max(0, Math.min(offset, seg.end - seg.start))
}

/**
 * The span of `source` behind `range`, a DOM Range inside `body`.
 *
 * Returns `{ start, end, text }`. `exact` is false when some selected content
 * could not be placed and the span was widened to cover it.
 */
export function sourceSpanForRange(body, source, range) {
  const segments = sourceSegments(body, source)
  let start = sourcePoint(segments, source, range.startContainer, range.startOffset, 'start')
  let end = sourcePoint(segments, source, range.endContainer, range.endOffset, 'end')
  if (end < start) [start, end] = [end, start]

  const startEdge = formattingEdge(range.startContainer, range.startOffset, 'start', body)
  const endEdge = formattingEdge(range.endContainer, range.endOffset, 'end', body)
  if (startEdge) {
    while (start > 0 && INLINE_MARKUP.has(source[start - 1])) start--
    if (startEdge.nodeName === 'A' && source[start - 1] === '[') start--
  }
  if (endEdge) {
    while (end < source.length && INLINE_MARKUP.has(source[end])) end++
    if (endEdge.nodeName === 'A' && source.startsWith('](', end)) {
      const close = source.indexOf(')', end + 2)
      if (close >= 0) end = close + 1
    }
  }

  // A selection across lines takes the first line's list or heading marker,
  // so what is pasted is the same block it was.
  if (source.slice(start, end).includes('\n')) {
    const lineStart = source.lastIndexOf('\n', start - 1) + 1
    if (LINE_PREFIX.test(source.slice(lineStart, start))) start = lineStart
  }

  const touched = segments.filter(s => {
    if (s.blank) return false
    return range.intersectsNode ? range.intersectsNode(s.node) : true
  })
  const exact = touched.every(s => s.start != null)
  return { start, end, text: source.slice(start, end), exact }
}

/** The message's markdown, as the renderer carries it on the body. */
export function messageSource(body) {
  const template = body.querySelector('template.message-md-source')
  return template ? template.content.textContent : null
}

/**
 * Where a span of the source shows in the rendering: the pieces of text runs
 * it covers, and the atoms it touches (an atom is drawn whole). Content the
 * source map could not place is not drawn.
 */
export function renderedPiecesForSpan(body, source, start, end) {
  const text = []
  const atoms = []
  for (const seg of sourceSegments(body, source)) {
    if (seg.start == null || seg.end <= start || seg.start >= end) continue
    if (seg.kind === 'atom') { atoms.push(seg.node); continue }
    const from = Math.max(0, start - seg.start)
    const to = Math.min(seg.node.data.length, end - seg.start)
    if (from < to) text.push({ node: seg.node, from, to })
  }
  return { text, atoms }
}
