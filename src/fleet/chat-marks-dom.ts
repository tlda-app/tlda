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
 * Corrections, with no added controls:
 * - tap a mark: live → cut → question → erased;
 * - with the highlighter tool, select words in a message: green marks them
 *   live, black cut, orange question.
 */

type ChatMark = { id: string; quote: string; status: 'live' | 'cut' | 'question'; human?: boolean }

const NEXT_STATUS: Record<ChatMark['status'], ChatMark['status'] | null> = {
  live: 'cut',
  cut: 'question',
  question: null,
}

/** Highlighter color → status. Other colors do not mark chat. */
export const HIGHLIGHTER_STATUS: Record<string, ChatMark['status']> = {
  green: 'live',
  'light-green': 'live',
  black: 'cut',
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

/** Draw every message's marks inside root. Safe to call on each render. */
export function applyChatMarks(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>('.message-body[data-chat-marks]').forEach(body => {
    if (body.querySelector('mark.chat-mark')) return
    for (const mark of readMarks(body)) {
      const text = body.textContent || ''
      const start = text.indexOf(mark.quote)
      if (start < 0 || !mark.quote) continue
      wrapRange(body, start, start + mark.quote.length, mark)
    }
  })
}

type Send = (type: string, body: Record<string, unknown>) => Promise<any>

/** Tap on a mark: advance its status, erasing after question. */
export function cycleChatMark(markEl: HTMLElement, send: Send, from: string) {
  const eventId = markEl.closest('[data-msg-id]')?.getAttribute('data-msg-id')
  const body = markEl.closest<HTMLElement>('.message-body')
  const id = markEl.dataset.markId
  if (!eventId || !body || !id) return
  const mark = readMarks(body).find(m => m.id === id)
  if (!mark) return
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
  const anchor = selection.getRangeAt(0).commonAncestorContainer
  const anchorEl = anchor.nodeType === Node.ELEMENT_NODE ? anchor as Element : anchor.parentElement
  const body = anchorEl?.closest('.message-body')
  const eventId = body?.closest('[data-msg-id]')?.getAttribute('data-msg-id')
  if (!body || !eventId) return false
  selection.removeAllRanges()
  send('chat-mark', { from, event_id: Number(eventId), quote: quote.trim(), status, ...(slide ? { slide } : {}) })
    .then(r => { if (!r?.ok) console.warn('[chat-marks] mark refused:', r?.error) })
    .catch(e => console.warn('[chat-marks] mark failed:', e?.message || e))
  return true
}
