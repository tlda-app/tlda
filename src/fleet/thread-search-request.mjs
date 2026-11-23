// The query a thread card makes, lifted out of `FleetChatShape` so a surface
// without a browser can make the same one.
//
// This is the step between a recorded `thread` call and the rows it stood for:
// `semanticOperationDescriptor` turns the activity row into a descriptor, and
// these functions turn that descriptor back into the `fleet-search` request the
// call originally made. The Markdown export needs exactly this, and a second
// copy of it would be a second answer to "what did that call return".
//
// Moved from the component unchanged except for the TypeScript annotations,
// which are removed here because this is a .mjs. The comments below are the
// originals and describe the same behaviour they described there.
import { threadAgentRequest } from './thread-agent-request.mjs'
import { decodeFilterEntities, parseMessageFilter } from '../../shared/fleet-labels.mjs'
import { buildFleetSearchFilters, parseSearchQuery } from './search-query.ts'
import { MAX_THREAD_PAGE_SIZE } from '../../shared/fleet-search-limits.mjs'
import { parseCanonicalEventReference } from '../../shared/canonical-references.mjs'

// `since`/`until` are relative to when the thread call ran, not to now: "2h"
// meant two hours before the agent read it. Anchor the shorthand on the
// descriptor's own timestamp so re-reading reproduces the window it asked for.
function threadWindowTimestamp(value, generatedAt) {
  if (value == null || value === '') return null
  const s = String(value).trim().toLowerCase()
  const anchorMs = generatedAt ? Date.parse(String(generatedAt)) : NaN
  const anchor = Number.isFinite(anchorMs) ? anchorMs : Date.now()
  if (s === 'now') return new Date(anchor).toISOString()
  const m = s.match(/^-?(\d+(?:\.\d+)?)\s*(m(?:in(?:utes?)?)?|h(?:r(?:s)?|ours?)?|d(?:ays?)?)$/)
  if (m) {
    const ms = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2][0]]
    return new Date(anchor - parseFloat(m[1]) * ms).toISOString()
  }
  const d = new Date(String(value))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

// The window a thread card covers. One card can stand for several paged thread
// calls (mergeSemanticInspected collects their ranges), so it is their union:
// earliest `since`, latest `until`.
export function threadWindow(descriptor) {
  const merged = Array.isArray(descriptor?.view?._semanticInspectedPages) ? descriptor.view._semanticInspectedPages : []
  let since = null
  let until = null
  let pageSize = 0
  for (const page of [descriptor?.inspected || {}, ...merged]) {
    const generatedAt = page?.generatedAt || descriptor?.generatedAt
    const pageSince = threadWindowTimestamp(page?.since ?? page?.after, generatedAt)
    const pageUntil = threadWindowTimestamp(page?.until ?? page?.before, generatedAt)
    if (pageSince && (!since || pageSince < since)) since = pageSince
    if (pageUntil && (!until || pageUntil > until)) until = pageUntil
    const size = Number(page?.page_size ?? page?.pageSize ?? page?.limit)
    if (Number.isFinite(size) && size > pageSize) pageSize = size
  }
  return { since, until, pageSize }
}

// Mirror what `thread` itself asks the server for, so the card renders the call
// that was made: an agent read is the caller/agent conversation, a filter read
// is the normalized message filter, and event types stay unset unless the call
// named them.
// `anchorMs` reaches the query parser for the same reason it does in
// `semanticSearchRequest`: a recorded filter can carry `since:30m`, and that
// span meant thirty minutes before the call that wrote it. Omitted, unchanged.
// The id a `thread({message_id})` call read, parsed the way `thread` parses it
// (mcp-server/fleet-tools.mjs): the bare number or its canonical `chat#<id>`.
function recordedMessageId(value) {
  if (value === undefined || value === null || value === '') return null
  const raw = String(value).trim()
  const canonical = parseCanonicalEventReference(raw)
  const id = canonical ? canonical.id : Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

export function threadSearchRequest(descriptor, agent, currentProject, anchorMs = undefined) {
  const view = descriptor?.view || {}
  // `thread` reads a named message before it looks at anything else, so the
  // card replays that read: the one row `id:` names.
  const messageId = recordedMessageId(view.message_id)
  const agentRequest = messageId ? null : threadAgentRequest(descriptor, agent, currentProject)
  const filters = agentRequest?.filters || { eventOnly: true, historyOnly: true, currentProject, throwOnError: true }
  // `me` is lexically bound to the activity row's caller. Keep the recorded
  // expression unchanged while evaluating it in the environment that issued it.
  if (descriptor?.caller) filters.me = descriptor.caller
  const requestedTypes = Array.isArray(view.types) ? view.types : []
  if (requestedTypes.length === 1) filters.eventType = requestedTypes[0]
  else if (requestedTypes.length > 1) filters.eventTypes = requestedTypes
  const { since, until, pageSize } = threadWindow(descriptor)
  if (since) filters.since = since
  if (until) filters.before = until
  if (messageId) {
    filters.filterExpression = `id:${messageId}`
  } else if (!agentRequest) {
    // A stored filter can arrive HTML-escaped, and this card re-runs it to draw
    // itself — so the reader sees `juxtaposition is not valid syntax in "skip
    // &lt;&gt; staff-lead"`, which blames the grammar for something the grammar
    // did not do.
    //
    // The escaping is NOT this app's doing. The live store holds it that way in
    // the tool input itself — `{"tool":"tlda/thread","input":{"filter":"skip
    // &lt;&gt; staff-lead"}}` — so a caller passed text it had copied out of
    // rendered output, while 39,742 stored events carry a raw `<>` with no
    // trouble at all. Nothing between here and the parser adds entities.
    //
    // Decoding is safe rather than permissive: `&lt;` and `&gt;` cannot occur
    // in an agent name or a label, so there is exactly one string this could
    // have meant, and it is the one the caller wrote before something rendered
    // it. This does not loosen the grammar — a filter that is still malformed
    // after decoding fails exactly as before, which is the part worth keeping:
    // making juxtaposition legal would turn a corrupt query into a successful
    // one with confidently wrong results.
    const raw = decodeFilterEntities(String(view.filter || descriptor?.filterExpression || ''))
    let filterExpression = ''
    try {
      const parsed = parseSearchQuery(raw, { anchorMs })
      if (!parsed.query && parsed.filters?.filterExpression) filterExpression = String(parsed.filters.filterExpression)
    } catch {
      filterExpression = ''
    }
    if (!filterExpression) {
      // Not a search-query expression — hand the raw filter to the message
      // grammar, the same second chance `thread` gives it. Throws on a filter
      // neither grammar accepts, which the view reports.
      parseMessageFilter(raw)
      filterExpression = raw
    }
    // An empty filter is not a thread read. searchFleet drops a falsy
    // filterExpression, so letting one through asks the server for the newest
    // events in the whole corpus and draws somebody else's conversation on this
    // card. Fail closed and let the view say so, the same way an unmatched name
    // in fleet-search yields an impossible id rather than everything.
    if (!filterExpression) throw new Error('thread call names no agent, task, or filter')
    filters.filterExpression = filterExpression
  }
  // A bounded time window is still a paged thread read. Replaying it as an
  // unbounded search exceeded the wire limit and broke cards on the index.
  const limit = Math.min(pageSize || 200, MAX_THREAD_PAGE_SIZE)
  return { query: '', limit, filters }
}

// A folded card still represents every recorded read. Replay each page using
// its own bounds; capping their combined range to one page drops older reads.
export function threadSearchRequests(descriptor, agent, currentProject) {
  const { _semanticInspectedPages: merged = [], ...view } = descriptor?.view || {}
  const requests = [descriptor?.inspected || {}, ...merged].map(page => {
    const generatedAt = page.generatedAt || descriptor?.generatedAt
    return threadSearchRequest({ ...descriptor, view, inspected: page, generatedAt }, agent, currentProject,
      generatedAt ? Date.parse(generatedAt) : undefined)
  })
  const seen = new Set()
  return requests.filter(request => {
    const key = JSON.stringify(request)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// `anchorMs` is handed to the query parser so a recorded query's relative time
// terms count back from the moment that query ran rather than from now. Omitted,
// the parser resolves against the current time and every existing caller is
// unchanged. The terms stay inside the filter expression; nothing is lifted out.
export function semanticSearchRequest(descriptor, limit, currentProject, before, anchorMs = undefined) {
  const view = descriptor?.view || {}
  const rawQuery = String(descriptor?.query || descriptor?.arg || view.query || '')
  let query = rawQuery
  let filters = {}
  try {
    const parsed = parseSearchQuery(rawQuery, { autoConjoin: true, anchorMs })
    query = parsed.query
    const parsedFilters = { ...(parsed.filters || {}) }
    delete parsedFilters.since
    delete parsedFilters.after
    delete parsedFilters.before
    filters = buildFleetSearchFilters(parsedFilters)
  } catch {
    filters = {}
  }
  if (descriptor?.filterExpression && !filters.filterExpression) filters.filterExpression = descriptor.filterExpression
  if (view.agent && !filters.agent && !filters.agentQuery) {
    if (String(view.agent).startsWith('fleet:')) filters.agent = view.agent
    else filters.agentQuery = view.agent
  }
  if (view.role) filters.role = view.role
  filters.throwOnError = true
  if (currentProject) filters.currentProject = currentProject
  if (before) filters.before = before
  return { query, limit, filters }
}
