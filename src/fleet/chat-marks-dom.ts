/**
 * Draws highlighter marks on chat messages and turns Skip's corrections into
 * marks (shared/chat-marks.mjs holds the rules; the server stores them).
 *
 * A message body carries its marks as `data-chat-marks`. After the row
 * renders, each mark's quoted words are found in the body's text and wrapped
 * in a see-through <mark> in the status color: live green, cut black,
 * question orange. A quote that the rendered text does not contain (math,
 * markdown formatting) is left undrawn; the mark still exists and agents
 * still read it.
 *
 * Yank — the black highlighter, cut: the markdown behind the selection goes
 * to the clipboard and a yank mark stays where it was taken from. Tapping a
 * yank mark copies it again. The source is the message text, mapped from the
 * selection by src/fleet/chat-source-map.mjs, so formatting and math come back
 * as written.
 *
 * Corrections, with no added controls:
 * - tap a mark: live → cut → question → erased;
 * - with the highlighter tool, select words in a message: green marks them
 *   live, orange question. (Black yanks; a cut is reached by tapping.)
 */

import { messageSource, renderedPiecesForSpan, sourceSpanForRange } from './chat-source-map.mjs'

type ChatMark = { id: string; quote: string; status: 'live' | 'cut' | 'question' | 'yank'; human?: boolean; start?: number; end?: number }

const NEXT_STATUS: Record<'live' | 'cut' | 'question', 'live' | 'cut' | 'question' | null> = {
  live: 'cut',
  cut: 'question',
  question: null,
}

/** The highlighter color that yanks: black, the cut highlighter. */
export const YANK_COLOR = 'black'

/** What a yank reports back: the copied markdown, or why there is none. */
export type YankReport = { text: string; exact: boolean } | { error: string }

/** Highlighter color → status. Other colors do not mark chat. */
export const HIGHLIGHTER_STATUS: Record<string, ChatMark['status']> = {
  green: 'live',
  'light-green': 'live',
  orange: 'question',
}

function readMarks(body: HTMLElement): ChatMark[] {
  try {
    const marks = JSON.parse(body.dataset.chatMarks || '[]')
    return Array.isArray(marks) ? marks : []
  } catch {
    return []
  }
}

/** Wrap [start, end) of the body's text in a <mark>, across text nodes. */
function wrapRange(body: HTMLElement, start: number, end: number, mark: ChatMark) {
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  const pieces: Array<{ node: Text; from: number; to: number }> = []
  let at = 0
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const len = node.data.length
    const from = Math.max(start - at, 0)
    const to = Math.min(end - at, len)
    if (from < to) pieces.push({ node, from, to })
    at += len
    if (at >= end) break
  }
  for (const { node, from, to } of pieces) {
    const range = body.ownerDocument.createRange()
    range.setStart(node, from)
    range.setEnd(node, to)
    const el = body.ownerDocument.createElement('mark')
    el.className = `chat-mark chat-mark-${mark.status}${mark.human ? ' chat-mark-human' : ''}`
    el.dataset.markId = mark.id
    el.dataset.markStatus = mark.status
    range.surroundContents(el)
  }
}

/** Draw a yank by where its source shows: text pieces wrapped, atoms outlined. */
function drawYank(body: HTMLElement, mark: ChatMark) {
  const source = messageSource(body)
  if (source == null || mark.start == null) return
  const end = mark.end ?? mark.start + mark.quote.length
  const { text, atoms } = renderedPiecesForSpan(body, source, mark.start, end)
  for (const { node, from, to } of text) {
    const range = body.ownerDocument.createRange()
    range.setStart(node, from)
    range.setEnd(node, to)
    const el = body.ownerDocument.createElement('mark')
    el.className = 'chat-mark chat-mark-yank chat-mark-human'
    el.dataset.markId = mark.id
    el.dataset.markStatus = 'yank'
    range.surroundContents(el)
  }
  for (const atom of atoms as HTMLElement[]) {
    atom.classList.add('chat-mark-yank-atom')
    atom.dataset.yankMarkId = mark.id
  }
}

/** Draw a planning mark by where its source shows, like a yank. */
function drawBySpan(body: HTMLElement, mark: ChatMark): boolean {
  const source = messageSource(body)
  if (source == null || mark.start == null) return false
  const end = mark.end ?? mark.start + mark.quote.length
  const { text, atoms } = renderedPiecesForSpan(body, source, mark.start, end)
  if (text.length === 0 && atoms.length === 0) return false
  for (const { node, from, to } of text) {
    const range = body.ownerDocument.createRange()
    range.setStart(node, from)
    range.setEnd(node, to)
    const el = body.ownerDocument.createElement('mark')
    el.className = `chat-mark chat-mark-${mark.status}${mark.human ? ' chat-mark-human' : ''}`
    el.dataset.markId = mark.id
    el.dataset.markStatus = mark.status
    range.surroundContents(el)
  }
  for (const atom of atoms as HTMLElement[]) {
    atom.classList.add(`chat-mark-${mark.status}-atom`)
    atom.dataset.markId = mark.id
  }
  return true
}

/** Draw every message's marks inside root. Safe to call on each render. */
export function applyChatMarks(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>('.message-body[data-chat-marks]').forEach(body => {
    if (body.querySelector('mark.chat-mark, [class*="chat-mark-"][class*="-atom"]')) return
    const marks = readMarks(body)
    // Yanks first: they are placed by source offset, which the planning marks'
    // wrapping does not change.
    for (const mark of marks) if (mark.status === 'yank') drawYank(body, mark)
    for (const mark of marks) {
      if (mark.status === 'yank') continue
      // Marks placed by source offset draw where that source renders, so a
      // mark over **bold** or math shows. Older marks, placed by their
      // rendered words, fall back to finding those words.
      if (drawBySpan(body, mark)) continue
      const text = body.textContent || ''
      const start = text.indexOf(mark.quote)
      if (start < 0 || !mark.quote) continue
      wrapRange(body, start, start + mark.quote.length, mark)
    }
  })
}

type Send = (type: string, body: Record<string, unknown>) => Promise<any>

/** Erase a mark outright (the eraser tool over chat). Works for yanks too. */
export function eraseChatMark(markEl: HTMLElement, send: Send, from: string) {
  const eventId = markEl.closest('[data-msg-id]')?.getAttribute('data-msg-id')
  const id = markEl.dataset.markId || (markEl as HTMLElement).dataset.yankMarkId
  if (!eventId || !id) return
  send('chat-mark', { from, event_id: Number(eventId), remove: id })
    .then(r => { if (!r?.ok) console.warn('[chat-marks] erase refused:', r?.error) })
    .catch(e => console.warn('[chat-marks] erase failed:', e?.message || e))
}

/** Tap on a mark: advance its status, erasing after question. */
export function cycleChatMark(markEl: HTMLElement, send: Send, from: string) {
  const eventId = markEl.closest('[data-msg-id]')?.getAttribute('data-msg-id')
  const body = markEl.closest<HTMLElement>('.message-body')
  const id = markEl.dataset.markId
  if (!eventId || !body || !id) return
  const mark = readMarks(body).find(m => m.id === id)
  if (!mark || mark.status === 'yank') return
  const next = NEXT_STATUS[mark.status]
  const request = next
    ? send('chat-mark', { from, event_id: Number(eventId), mark_id: id, status: next })
    : send('chat-mark', { from, event_id: Number(eventId), remove: id })
  request
    .then(r => { if (!r?.ok) console.warn('[chat-marks] change refused:', r?.error) })
    .catch(e => console.warn('[chat-marks] change failed:', e?.message || e))
}

/**
 * A text selection made with the highlighter inside one message body becomes
 * a mark. Returns true when it handled the selection.
 */
export function markChatSelection(color: string, send: Send, from: string, slide?: Record<string, unknown> | null): boolean {
  const status = HIGHLIGHTER_STATUS[color]
  if (!status) return false
  const selection = window.getSelection()
  const quote = selection?.toString() || ''
  if (!selection || !quote.trim() || selection.rangeCount === 0) return false
  const range = selection.getRangeAt(0)
  const anchor = range.commonAncestorContainer
  const anchorEl = anchor.nodeType === Node.ELEMENT_NODE ? anchor as Element : anchor.parentElement
  const body = anchorEl?.closest<HTMLElement>('.message-body')
  const eventId = body?.closest('[data-msg-id]')?.getAttribute('data-msg-id')
  if (!body || !eventId) return false
  // Quote the markdown behind the words, as a yank does. The rendered words
  // alone often do not occur in the stored text — a drag across **bold**
  // renders without the asterisks — and the server rightly refuses them.
  const source = messageSource(body)
  const span = source != null ? sourceSpanForRange(body, source, range) : null
  selection.removeAllRanges()
  const payload = span
    ? { from, event_id: Number(eventId), quote: span.text, start: span.start, status, ...(slide ? { slide } : {}) }
    : { from, event_id: Number(eventId), quote: quote.trim(), status, ...(slide ? { slide } : {}) }
  send('chat-mark', payload)
    .then(r => { if (!r?.ok) console.warn('[chat-marks] mark refused:', r?.error) })
    .catch(e => console.warn('[chat-marks] mark failed:', e?.message || e))
  return true
}

/** Put text on the clipboard. Resolves false when the browser refused. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // No async clipboard (an insecure origin, an old browser): the selection
    // route, which a gesture still allows.
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    let ok = false
    try { ok = document.execCommand('copy') } catch { ok = false }
    area.remove()
    return ok
  }
}

/** The yank mark an element shows, if it is one: a wrapped run or an atom. */
export function yankMarkFor(el: Element | null): { body: HTMLElement; mark: ChatMark } | null {
  const host = el?.closest('mark.chat-mark-yank, .chat-mark-yank-atom') as HTMLElement | null
  const body = host?.closest<HTMLElement>('.message-body')
  if (!host || !body) return null
  const id = host.dataset.markId || host.dataset.yankMarkId
  const mark = readMarks(body).find(m => m.id === id && m.status === 'yank')
  return mark ? { body, mark } : null
}

/** Tap on a yank mark: copy what it holds again. */
export function reyankChatMark(el: Element, report: (r: YankReport) => void) {
  const found = yankMarkFor(el)
  if (!found) return
  void copyText(found.mark.quote).then(ok => report(ok
    ? { text: found.mark.quote, exact: true }
    : { error: 'The browser refused the clipboard; nothing was copied.' }))
}

/**
 * A selection made with the yank color inside one message body: copy the
 * markdown behind it and leave a yank mark there. Returns true when it handled
 * the selection.
 */
export function yankChatSelection(color: string, send: Send, from: string, report: (r: YankReport) => void): boolean {
  if (color !== YANK_COLOR) return false
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || !selection.toString().trim()) return false
  const range = selection.getRangeAt(0)
  const anchor = range.commonAncestorContainer
  const anchorEl = anchor.nodeType === Node.ELEMENT_NODE ? anchor as Element : anchor.parentElement
  const body = anchorEl?.closest<HTMLElement>('.message-body')
  const eventId = body?.closest('[data-msg-id]')?.getAttribute('data-msg-id')
  if (!body || !eventId) return false
  const source = messageSource(body)
  if (source == null) {
    // A row rendered without its markdown (an optimistic echo before the
    // server's copy arrives): there is no source to map to.
    report({ error: 'This message has no markdown to copy yet; yank it again once it has been sent.' })
    return true
  }
  const span = sourceSpanForRange(body, source, range)
  selection.removeAllRanges()
  void copyText(span.text).then(ok => {
    if (!ok) { report({ error: 'The browser refused the clipboard; nothing was copied.' }); return }
    report({ text: span.text, exact: span.exact })
    send('chat-mark', { from, event_id: Number(eventId), quote: span.text, start: span.start, status: 'yank' })
      .then(r => { if (!r?.ok) report({ error: `Copied, but the mark was not kept: ${r?.error ?? 'the server gave no reason'}` }) })
      .catch(e => report({ error: `Copied, but the mark was not kept: ${e?.message || e}` }))
  })
  return true
}
