/**
 * Highlighter marks on chat messages: a reader's statement of what each part
 * of a planning conversation is.
 *
 *   live     — the current version of something he asked for   (green)
 *   cut      — a version a later message replaced              (black)
 *   question — the reader cannot tell                          (orange)
 *
 * A mark covers an exact span of the message text, found by quoting it, so a
 * mark can only cover words that are actually in the message. Marks live in
 * the message's metadata (`chat_marks`); the text itself is never changed.
 *
 * A human's mark wins: a new mark replaces the marks it overlaps, except that
 * an agent cannot replace a human's mark. A human erases or re-marks; the
 * agent reads the result back.
 */

export const CHAT_MARK_STATUSES = ['live', 'cut', 'question']

export const CHAT_MARK_COLORS = { live: 'green', cut: 'black', question: 'orange' }

/**
 * A yank: a person copied the markdown behind part of a message, and the mark
 * shows where. It says nothing about the plan, so it neither replaces nor is
 * replaced by a planning mark and is left out of the plan. Its quote is the
 * source exactly as copied, found at the offset the copy was taken from.
 */
export const YANK = 'yank'

/** Start offset of the nth (1-based) occurrence of quote in text, or -1. */
function occurrenceStart(text, quote, occurrence) {
  let at = -1
  for (let i = 0; i < occurrence; i++) {
    at = text.indexOf(quote, at + 1)
    if (at < 0) return -1
  }
  return at
}

function countOccurrences(text, quote) {
  let n = 0
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) n++
  return n
}

/**
 * Add a mark. Returns { marks } on success or { error } with what was found.
 * `by` is the marker's id; `byHuman` says whether it is a person.
 */
export function addChatMark(marks, { text, quote, occurrence = 1, start: pinnedStart, status, by, byHuman = false, at = new Date().toISOString(), id, slide = null }) {
  const current = Array.isArray(marks) ? marks : []
  if (status !== YANK && !CHAT_MARK_STATUSES.includes(status)) {
    return { error: `status must be one of ${CHAT_MARK_STATUSES.join(', ')}; got ${JSON.stringify(status)}` }
  }
  if (typeof quote !== 'string' || !quote.trim()) return { error: 'quote is empty' }
  if (typeof text !== 'string') return { error: 'the message has no text' }
  const n = countOccurrences(text, quote)
  if (n === 0) {
    return { error: `the quote does not occur in the message. Quote: ${JSON.stringify(quote)}. Message text (${text.length} chars): ${JSON.stringify(text.length > 600 ? text.slice(0, 600) + '…' : text)}` }
  }
  let start
  if (pinnedStart != null) {
    // Placed by offset, as a yank is: the quote must be what is there.
    if (!Number.isInteger(pinnedStart) || text.slice(pinnedStart, pinnedStart + quote.length) !== quote) {
      return { error: `the quote is not at offset ${JSON.stringify(pinnedStart)} of the message; found ${JSON.stringify(text.slice(pinnedStart, pinnedStart + quote.length))} there` }
    }
    start = pinnedStart
  } else {
    const occ = Number.isInteger(occurrence) && occurrence >= 1 ? occurrence : 1
    if (occ > n) return { error: `the quote occurs ${n} time(s) in the message; occurrence ${occ} does not exist` }
    start = occurrenceStart(text, quote, occ)
  }
  const end = start + quote.length
  // Yanks and planning marks are different statements and overlap freely.
  const overlapping = current.filter(m => m.start < end && start < m.end && (m.status === YANK) === (status === YANK))
  if (!byHuman) {
    const human = overlapping.find(m => m.human)
    if (human) {
      return { error: `${human.by} marked ${JSON.stringify(text.slice(human.start, human.end))} as ${human.status} at ${human.at}; a person's mark is not replaced by an agent's` }
    }
  }
  const mark = {
    id: id || `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    start, end, quote, status, by, at,
    ...(slide ? { slide } : {}),
    ...(byHuman ? { human: true } : {}),
  }
  const kept = current.filter(m => !overlapping.includes(m))
  return { marks: [...kept, mark].sort((a, b) => a.start - b.start), mark, replaced: overlapping }
}

/** Remove a mark by id. An agent cannot remove a human's mark. */
export function removeChatMark(marks, { id, byHuman = false }) {
  const current = Array.isArray(marks) ? marks : []
  const mark = current.find(m => m.id === id)
  if (!mark) return { error: `no mark ${JSON.stringify(id)} on this message; its marks: ${current.map(m => `${m.id} (${m.status})`).join(', ') || 'none'}` }
  if (mark.human && !byHuman) return { error: `${mark.by} made mark ${id}; a person's mark is not removed by an agent` }
  return { marks: current.filter(m => m.id !== id), removed: mark }
}

/** Change a mark's status in place. An agent cannot change a human's mark. */
export function restatusChatMark(marks, { id, status, by, byHuman = false, at = new Date().toISOString(), slide }) {
  const current = Array.isArray(marks) ? marks : []
  if (status == null) status = current.find(m => m.id === id)?.status
  if (!CHAT_MARK_STATUSES.includes(status)) {
    return { error: `status must be one of ${CHAT_MARK_STATUSES.join(', ')}; got ${JSON.stringify(status)}` }
  }
  const mark = current.find(m => m.id === id)
  if (!mark) return { error: `no mark ${JSON.stringify(id)} on this message; its marks: ${current.map(m => `${m.id} (${m.status})`).join(', ') || 'none'}` }
  if (mark.human && !byHuman) return { error: `${mark.by} made mark ${id}; a person's mark is not changed by an agent` }
  const { human: _human, ...rest } = mark
  const next = { ...rest, status, by, at, ...(slide !== undefined ? { slide } : {}), ...(byHuman ? { human: true } : {}) }
  if (next.slide == null) delete next.slide
  return { marks: current.map(m => (m.id === id ? next : m)), mark: next }
}

/**
 * The message text with its marks inline, for agents:
 *   ⟦live: same center different widths⟧   (an agent's mark)
 *   ⟦cut✎: the matrix slide⟧               (✎ = a person marked it)
 */
export function formatChatMarks(text, marks) {
  if (typeof text !== 'string' || !Array.isArray(marks) || marks.length === 0) return text
  let out = ''
  let at = 0
  for (const m of [...marks].sort((a, b) => a.start - b.start)) {
    if (m.start < at || m.end > text.length || text.slice(m.start, m.end) !== m.quote) continue
    out += text.slice(at, m.start) + `⟦${m.status}${m.human ? '✎' : ''}${m.slide ? ` → ${slideLabel(m.slide)}` : ''}: ${m.quote}⟧`
    at = m.end
  }
  return out + text.slice(at)
}

/** "slide #spread \"Spread\"", "near slide #matrix", or "new slide after #matrix". */
export function slideLabel(slide) {
  if (!slide) return 'unplaced'
  if (slide.afterId) return `new slide after #${slide.afterId}`
  return `${slide.near ? 'near slide' : 'slide'} ${slide.id ? `#${slide.id}` : '(no id)'}${slide.title ? ' ' + JSON.stringify(slide.title) : ''}`
}

/**
 * The plan for a deck, read off the marks: each slide in order with its marks,
 * oldest first, then marks with no slide. `messages` are chat events
 * ({ id, timestamp, text, metadata.chat_marks }).
 */
export function formatChatPlan(messages, { deck = null, slideOrder = null } = {}) {
  const bySlide = new Map()
  const unplaced = []
  let count = 0
  const currentOrderById = new Map()
  if (Array.isArray(slideOrder)) {
    for (const [index, id] of slideOrder.entries()) {
      if (typeof id === 'string' && id) currentOrderById.set(id, index + 1)
    }
  }
  for (const msg of [...messages].sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))) {
    for (const m of msg.metadata?.chat_marks || []) {
      if (m.status === YANK) continue
      // A mark belongs to the deck its slide names; a mark with no slide, to
      // the deck the message was sent while viewing.
      if (deck && (m.slide ? m.slide.deck : msg.metadata?.context?.doc) !== deck) continue
      const line = `  ${m.status}${m.human ? '✎' : ''}  chat#${msg.id}  ${JSON.stringify(m.quote)}`
      count++
      if (!m.slide) { unplaced.push(line); continue }
      // One group per slide: by its section id when it has one (the number
      // can differ between marks made before and after an insert).
      // The current deck order resolves section ids for this plan. A stored
      // number remains a fallback for ids absent from the deck.
      const key = m.slide.afterId ? `after:${m.slide.afterId}` : `#${m.slide.id}`
      const currentN = currentOrderById.get(m.slide.afterId || m.slide.id)
      const baseN = Number.isFinite(currentN) ? currentN : (Number.isFinite(m.slide.n) ? m.slide.n : Infinity)
      const order = baseN + (m.slide.afterId ? 0.5 : 0)
      if (!bySlide.has(key)) bySlide.set(key, { label: slideLabel(m.slide), order, lines: [] })
      const group = bySlide.get(key)
      group.order = order
      group.label = slideLabel(m.slide)
      group.lines.push(line)
    }
  }
  if (count === 0) return null
  const out = []
  for (const { label, lines } of [...bySlide.values()].sort((a, b) => a.order - b.order)) {
    out.push(label, ...lines)
  }
  if (unplaced.length) out.push('unplaced', ...unplaced)
  return out.join('\n')
}
