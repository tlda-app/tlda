const EVENT_TYPE_RE = /^[a-z][a-z0-9_-]*$/
const EVENT_ID_RE = /^\d+$/
const UNTYPED_EVENT_ID_RE = /^#?(\d{6,10})$/
const EVENT_RANGE_RE = /^(?:([a-z][a-z0-9_-]*)?#)?(\d{6,10})\s*[–—-]\s*(?:(?:[a-z][a-z0-9_-]*)?#)?(\d{6,10})$/
const SEARCH_ID_RE = /^(msg|session):(\d+)$/

export function canonicalEventReference(type, id) {
  const eventType = String(type || '').trim()
  const eventId = String(id ?? '').trim()
  if (!EVENT_TYPE_RE.test(eventType) || !EVENT_ID_RE.test(eventId)) return null
  return `${eventType}#${eventId}`
}

export function parseCanonicalEventReference(value) {
  const text = String(value || '').trim()
  const untyped = text.match(UNTYPED_EVENT_ID_RE)
  if (untyped) {
    const id = Number(untyped[1])
    return Number.isSafeInteger(id) && id > 0 ? { type: null, id, canonical: `#${id}` } : null
  }
  const hash = text.indexOf('#')
  if (hash <= 0 || text.indexOf('#', hash + 1) !== -1) return null
  const type = text.slice(0, hash)
  const id = text.slice(hash + 1)
  if (type === 'event' && EVENT_ID_RE.test(id)) {
    return { type: null, id: Number(id), canonical: `#${id}` }
  }
  return canonicalEventReference(type, id) ? { type, id: Number(id), canonical: text } : null
}

export function parseCanonicalEventRangeReference(value) {
  const text = String(value || '').trim()
  const match = text.match(EVENT_RANGE_RE)
  if (!match) return null
  const type = match[1] && EVENT_TYPE_RE.test(match[1]) ? match[1] : null
  const a = Number(match[2])
  const b = Number(match[3])
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0 || b <= 0) return null
  const startId = Math.min(a, b)
  const endId = Math.max(a, b)
  return { type, startId, endId, canonical: text }
}

export function canonicalSearchReference(source, id) {
  const searchId = `${String(source || '').trim()}:${String(id ?? '').trim()}`
  return SEARCH_ID_RE.test(searchId) ? `search#${searchId}` : null
}

export function parseCanonicalSearchReference(value) {
  const text = String(value || '').trim()
  if (!text.startsWith('search#')) return null
  const match = text.slice('search#'.length).match(SEARCH_ID_RE)
  if (!match) return null
  return { source: match[1], id: Number(match[2]), canonical: text }
}

export function parseCanonicalReference(value) {
  return parseCanonicalEventRangeReference(value) || parseCanonicalEventReference(value) || parseCanonicalSearchReference(value)
}

export const CANONICAL_REFERENCE_SOURCE = String.raw`\b(?:[a-z][a-z0-9_-]*#\d+|search#(?:msg|session):\d+)\b`
export const CANONICAL_RANGE_REFERENCE_SOURCE = String.raw`\b(?:[a-z][a-z0-9_-]*#)\d{6,10}\s*[–—-]\s*(?:[a-z][a-z0-9_-]*#|#)?\d{6,10}\b`
