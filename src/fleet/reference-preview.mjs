import { esc, renderChatLine } from './chat-render.mjs'
import { convertChatEvent } from './convert-chat-event.mjs'
import { parseDocPlace } from '../../shared/doc-place.mjs'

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

/** Check only a hovered current document, never a writer/rendering endpoint. */
export function documentLinkTarget(value, baseUrl) {
  try {
    const base = new URL(baseUrl)
    const target = new URL(value, base)
    if (target.origin !== base.origin || !/^https?:$/.test(target.protocol)
      || !target.pathname.startsWith('/docs/')
      || target.username || target.password || target.search) return null
    return target.href
  } catch { return null }
}

export async function loadDocumentLinkPreview(value, baseUrl, fetcher = fetch) {
  const destination = documentLinkTarget(value, baseUrl)
  if (!destination) return { state: 'unknown', html: '<div>Document availability cannot be checked here.</div>' }
  const result = (state, label) => ({ state, destination, label,
    html: `<div class="document-link-destination">${esc(destination)}</div><div${state === 'unavailable' ? ' class="reference-preview-unavailable"' : ''}>${esc(label)}</div>` })
  let path
  try { path = decodeURIComponent(new URL(destination).pathname) }
  catch { return result('unknown', 'Document address could not be decoded.') }
  if (path.includes('/history/'))
    return result('unknown', 'Historical document availability was not checked.')
  let state = 'unknown'
  let label = 'Could not check document availability.'
  try {
    const response = await fetcher(destination, {
      method: 'HEAD', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    state = response.ok ? 'available' : 'unavailable'
    label = response.ok ? 'Document available.' : `Document unavailable (HTTP ${response.status}).`
  } catch (error) {
    label = `Availability check failed: ${error?.name === 'TimeoutError' ? 'request timed out after 5 seconds' : error?.message || 'network request failed'}.`
  }
  return result(state, label)
}

/** Show where an ordinary link goes, without requesting or changing it. */
export function renderLinkDestinationPreview(value, baseUrl) {
  if (!value || value.startsWith('#')) return null
  let destination
  try { destination = new URL(value, baseUrl) } catch { return null }
  if (!/^https?:$/.test(destination.protocol)) return null
  destination.username = ''
  destination.password = ''
  const hideCredentials = params => {
    let changed = false
    for (const key of [...params.keys()]) {
      if (!/^(token|classroomToken|access_token|refresh_token)$/i.test(key)) continue
      params.set(key, '[hidden]')
      changed = true
    }
    return changed
  }
  hideCredentials(destination.searchParams)
  const fragment = new URLSearchParams(destination.hash.slice(1))
  if (hideCredentials(fragment)) destination.hash = fragment.toString()
  return `<div class="document-link-destination">${esc(destination.href)}</div>`
}

/**
 * A deck place a slide preview may show in a frame: this origin's `/docs/`
 * page route (a past build's `/docs/<project>/history/shadow-<hash>/quarto/`
 * route included, and the app route `/docs/<project>/app/<file>.html` read as
 * its page) with a fragment naming a slide, a heading or a line, written
 * relative or as an absolute URL of this origin. Never another
 * origin, a URL carrying credentials, or one with a query, which is where
 * tokens travel. Null for anything else.
 */
export function slidePreviewTarget(value, baseUrl) {
  let base
  let target
  try {
    base = new URL(baseUrl)
    target = new URL(value, base)
  } catch { return null }
  if (target.origin !== base.origin || !/^https?:$/.test(target.protocol)
    || target.username || target.password || target.search) return null
  const place = parseDocPlace(`${target.pathname}${target.hash}`)
  if (!place?.place) return null
  // The app route (`/docs/<project>/app/<file>.html`) is the editing
  // workspace around the page `/docs/<project>/<file>.html`: the frame shows
  // that page, and the link itself still opens the workspace.
  const app = !place.version && place.file.startsWith('app/')
  const file = app ? place.file.slice('app/'.length) : place.file
  const path = app ? `/docs/${place.project}/${file}` : place.url
  return { path, project: place.project, version: place.version, file, place: place.place,
    href: `${target.origin}${place.url}#${place.fragment}` }
}
