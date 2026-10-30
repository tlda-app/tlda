import { esc, renderChatLine } from './chat-render.mjs'
import { convertChatEvent } from './convert-chat-event.mjs'

// A reference is evidence of a particular recorded message, not the latest
// amendment shown in the conversation. Keep its own date and time visible.
export function referenceTimeHtml(event) {
  const date = event?.timestamp ? new Date(event.timestamp) : null
  if (!date || Number.isNaN(date.getTime())) {
    return '<div class="reference-preview-time">Time unavailable</div>'
  }
  const label = date.toLocaleString([], {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  })
  return `<div class="reference-preview-time"><time datetime="${date.toISOString()}" title="${date.toISOString()}">${esc(label)}</time></div>`
}

export function renderReferencePreview(event, ctx) {
  return referenceTimeHtml(event) + (ctx
    ? renderChatLine(event, ctx)
    : `<div class="chat-line">${esc(event.text || '(no content)')}</div>`)
}

export async function loadReferencePreview(eventRef, searchRef, liveEvents, ctx, fetcher = fetch) {
  const reference = eventRef || searchRef
  try {
    let event = eventRef && liveEvents.find(ev =>
      Number(ev._dbId ?? ev.id) === eventRef.id && ev.type === eventRef.type)
    if (!event) {
      const url = eventRef
        ? `/api/events/${encodeURIComponent(eventRef.type)}/${eventRef.id}`
        : `/api/search-results/${searchRef.source}/${searchRef.id}`
      const response = await fetcher(url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      const row = eventRef ? data.event : data.result
      if (!row || Number(row.id) !== reference.id || (eventRef && row.type !== eventRef.type)) {
        throw new Error('record unavailable')
      }
      event = convertChatEvent(searchRef?.source === 'session'
        ? { ...row, type: row.role === 'user' ? 'terminal_user' : 'terminal_assistant', from: row.agentId }
        : row)
    }
    return renderReferencePreview(event, ctx)
  } catch (error) {
    return `<div class="reference-preview-unavailable">Reference ${esc(reference.canonical)} unavailable (${esc(error.message)}).</div>`
  }
}
