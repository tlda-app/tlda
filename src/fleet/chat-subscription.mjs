// chat-subscription — a chat is a filter and a window, and the server answers it.
//
// This is the client side of the one-path design. A panel says "here is my
// filter and how much I can show"; the server decides membership and sends the
// matching events. The client does NOT decide membership: no roster lookup, no
// name resolution, no per-panel buffer, no local predicate. That is the whole
// point — a client-side predicate that agrees with the server's is still two
// implementations, and two implementations drift. Tonight's bug was exactly
// that drift: the live path re-resolved names per event against a paged roster
// while the history path used a resolved id set, so a panel could be empty and
// stuck at the same time.
//
// The one piece of client-side routing that legitimately remains is an
// optimistic send: a row the server has never seen goes into the buffer of the
// chat that sent it, keyed by that chat's own id. That is not a filter
// decision, and it must never become one.

import { log } from '../logger.ts'
import { noteServerDelivery } from './filter-equivalence.mjs'

const NS = 'chat-subscription'

/** @type {Map<string, {filter: unknown, window: number, onEvents: (events: readonly object[], meta: {subId: string, reason: string, browserReceivedAtMs?: number, hasMore?: boolean, nextCursor?: string|null, truncated?: boolean, error?: string|null}) => void, humanId: string|null, humanName: string|null, correlationKey: string|null, newestHeld: (() => string|null)|null, filterKey: string, supportsHistoryIds: boolean, exhaustedBefore: string|null, continuation: {anchor: string|null, cursor: string}|null}>} */
const _subs = new Map()
let _nextSubId = 1

/** Wire the transport that carries subscribe/unsubscribe. Set once at init. */
let _send = null
// The server process that answered this tab's most recent history page. A
// reconnect names it so the server can tell its own restart from this tab's
// dropped socket; see resubscribeAll().
let _serverBootId = null
export function setChatSubscriptionTransport(send) { _send = send }

// A primitive boundary lets React re-arm on the next ID within the same
// timestamp. Fixed-width decimal IDs sort in SQLite's numeric ID order.
export function chatHistoryCursor(timestamp, id) {
  if (!timestamp) return null
  const number = Number(id)
  return Number.isSafeInteger(number) && number > 0
    ? timestamp + '#' + String(number).padStart(16, '0')
    : timestamp
}

/**
 * Send one subscription message and record what ACTUALLY happened to it.
 *
 * Every call site here used to wrap `_send` in its own `try/catch`. All four
 * were dead code: `_send` is `browserFleetTransport.ephemeral`, whose adapter
 * (`sendBrowserRequestAttempt`) is `async`, so it returns a pending promise and
 * throws nothing a synchronous `catch` can see. The catches had never fired
 * once. On 2026-08-12 three real `subscribe-filter` failures occurred in two of
 * Skip's tabs — `WS request idle timeout after 45000ms`, each paired with an
 * `unsubscribe-filter` failure a millisecond earlier, so a refilter — and the
 * branch that exists to say `subscribe-filter send failed` said nothing.
 *
 * `async` here is load-bearing rather than decorative: it funnels BOTH modes
 * into one catch. `_send` can still throw synchronously (the transport rejects
 * an unknown operation or a missing mode before the adapter runs), and awaiting
 * turns that into the same rejection as a lost acknowledgement.
 *
 * The record names the `subId` and the `filterKey`. That is the whole point: the
 * truth was already in `client.log` as a `fleet-transport` terminal error, and
 * it could not be joined to a panel because the only record that named the
 * subscription was the one that overstated it.
 *
 * ACKNOWLEDGED, never DELIVERED. The server registers the subscription before it
 * replies (`unified-server.mjs`, `subscribe()` then `reply()`), so a lost reply
 * is not a lost subscription — on 2026-08-12 a panel kept receiving for forty
 * minutes after its own subscribe "failed". Resolving false means the server
 * never answered, and nothing stronger.
 *
 * Never rejects, so callers may collect these with `Promise.all` without adding
 * an unhandled rejection of their own.
 *
 * @param {'subscribe-filter'|'unsubscribe-filter'} operation
 * @param {Record<string, unknown>} payload
 * @param {{subId: string, filterKey?: string|null, site: string}} meta
 * @returns {Promise<boolean>} true if the server acknowledged.
 */
async function sendSubscription(operation, payload, { subId, filterKey = null, site }) {
  try {
    await _send(operation, payload)
    return true
  } catch (e) {
    log.metric(NS, `${operation} NOT acknowledged`, {
      subId, filterKey, site, error: String(e?.message || e),
    })
    return false
  }
}

/**
 * Subscribe a chat to its filter. Returns a dispose function.
 *
 * @param {unknown} filter DNF filter, exactly as the shape stores it. Sent
 *   verbatim — the client never interprets it.
 * @param {number} window How many messages this chat can show. The shape knows
 *   its own size; there is no magic number here on purpose.
 * @param {(events: readonly object[], meta: {subId: string, reason: string, browserReceivedAtMs?: number, hasMore?: boolean, nextCursor?: string|null, truncated?: boolean, error?: string|null}) => void} onEvents
 * @param {{humanId?: string|null, humanName?: string|null, correlationKey?: string|null, newestHeld?: (() => string|null)|null}} [identity]
 *   `newestHeld` is for a subscriber that holds its rows outside the event
 *   buffers: it returns the timestamp of the newest server row it holds, which
 *   a reconnect after a server restart asks the rows after. See resubscribeAll().
 */
export function subscribeChat(filter, window, onEvents, { humanId = null, humanName = null, correlationKey = null, newestHeld = null } = {}) {
  const subId = `sub${_nextSubId++}`
  // filter and window are retained so a reconnect can re-send the subscription
  // without the caller having to remember it — resubscribeAll needs them.
  // correlationKey ties this subscription to the client-side buffer that holds
  // the same conversation, so the equivalence comparator can line up the two
  // verdicts for one event. Without it the two streams are keyed differently and
  // cannot be compared at all.
  // filterKey is stored because dispatchFilterEvent read sub.filterKey and it
  // was never set — every disagreement record came out with filterKey: null,
  // which is the field you need to know WHICH panel disagreed.
  // There is no history cursor here. Where the panel's scrollback ends is a
  // fact about the buffer — the oldest row it is holding — so it is READ from
  // the buffer at the moment someone scrolls up, not stored alongside it. A
  // stored copy is a second record of the same fact, and only one of the two
  // moved when a live-tail trim dropped the oldest rows: the cursor kept
  // pointing older than anything still on screen, so paging asked for rows
  // BELOW the hole the trim had just made and nothing ever asked for the hole.
  //
  // The server's end-of-history answer belongs to a boundary too. Returning
  // to the live tail may discard older rows; that does not make the buffer's
  // new, later boundary the end of history. Remember only the boundary below
  // which the server established there are no rows, not a permanent stop flag.
  _subs.set(subId, {
    filter, window, onEvents, humanId, humanName, correlationKey, newestHeld,
    filterKey: JSON.stringify(filter ?? null),
    supportsHistoryIds: false,
    exhaustedBefore: null,
    continuation: null,
  })
  if (_send) {
    // Surfaced, never swallowed: a subscribe that silently fails is a panel that
    // shows nothing forever, which is the failure mode we are removing. This is
    // the site the 2026-08-12 failures were on.
    void sendSubscription(
      'subscribe-filter',
      { subId, filter, humanId, humanName, window },
      { subId, filterKey: JSON.stringify(filter ?? null), site: 'subscribe' },
    )
  } else {
    log.metric(NS, 'subscribe-filter before transport was set', { subId })
  }
  return () => {
    _subs.delete(subId)
    // A failed unsubscribe leaves a subscription the server drops on close, so
    // it is not urgent — but it is recorded, because the pairing of a failed
    // unsubscribe with a failed subscribe one millisecond later is what
    // identified a refilter as the site of the 2026-08-12 failures.
    if (_send) void sendSubscription('unsubscribe-filter', { subId }, { subId, site: 'dispose' })
  }
}

/**
 * A subscription for arrivals only. Its window is 0, so the server reads no
 * history for it -- on subscribe or on any reconnect. For a consumer that acts
 * on new messages and would discard a history page anyway.
 *
 * @param {unknown} filter
 * @param {(events: readonly object[], meta: {subId: string, reason: string, browserReceivedAtMs?: number, hasMore?: boolean, nextCursor?: string|null, truncated?: boolean, error?: string|null}) => void} onEvents
 * @param {{humanId?: string|null, humanName?: string|null, correlationKey?: string|null, newestHeld?: (() => string|null)|null}} [options]
 */
export function subscribeChatArrivals(filter, onEvents, options) {
  return subscribeChat(filter, 0, onEvents, options)
}

/**
 * Dispatch a server push to the subscription that asked for it.
 * Called from the fleet socket's message handler.
 *
 * A push for an unknown subId is reported rather than dropped: it means the
 * server believes in a subscription this client does not, which is the kind of
 * disagreement that goes unnoticed until a panel is mysteriously empty.
 */
export function dispatchFilterEvent(data) {
  if (!data || !data.subId) return false
  const browserReceivedAtMs = Date.now()
  const sub = _subs.get(data.subId)
  if (!sub) {
    log.metric(NS, 'filter-event for an unknown subscription', { subId: data.subId })
    return false
  }
  const event = data.event || null
  if (!event) return false
  // An updateOnly push is a re-send of a row that changed, not the arrival of a
  // new event, and it rides the envelope rather than the row so the stored event
  // is unchanged.
  const updateOnly = !!data.updateOnly
  // DELIBERATE HOLE IN THIS DENOMINATOR, and whoever reads the comparator later
  // needs to know it is here. noteServerDelivery feeds the live-vs-client
  // equivalence check, whose disagreements gate deleting the old client path. A
  // re-fire is not a delivery of a new event, so counting it would inflate the
  // server side — and once the panel deliberately declines to insert a row it
  // does not hold, the comparator would read that as the client LOSING an event
  // and manufacture exactly the disagreement it exists to detect. Excluded here,
  // at the one place that can tell the two apart.
  if (!updateOnly) {
    noteServerDelivery(sub.correlationKey || data.subId, event.id ?? event._dbId, sub.filterKey)
  }
  sub.onEvents([event], {
    subId: data.subId,
    reason: updateOnly ? 'update' : (data.reason || 'live'),
    browserReceivedAtMs,
  })
  return true
}

/**
 * Dispatch the initial window the server queried for a subscription.
 *
 * Same shape as a live push, one call with many events and `reason: 'history'`,
 * so a panel has exactly one intake path and cannot render a message one way
 * because it arrived live and another because it arrived from history. That
 * divergence is the bug this whole design removes.
 */
export function dispatchFilterEvents(data) {
  if (!data || !data.subId) return false
  const sub = _subs.get(data.subId)
  if (!sub) {
    log.metric(NS, 'filter-events for an unknown subscription', { subId: data.subId })
    return false
  }
  if (data.error) {
    // A panel that silently shows nothing is the failure mode being removed, so
    // a failed history query is recorded rather than left as an empty panel.
    log.metric(NS, 'history query failed for a subscription', { subId: data.subId, error: data.error, filterKey: sub.filterKey })
  }
  const events = Array.isArray(data.events) ? data.events : []
  if (Number.isSafeInteger(data.bootId)) _serverBootId = data.bootId
  if (!data.error) sub.supportsHistoryIds = Object.hasOwn(data, 'requestBeforeId')
  // Only a page we asked for by boundary says anything about what lies below
  // one. A reconnect or identity refresh replays the NEWEST page, which reaches
  // the deep end of history only in a conversation short enough to fit in one
  // page — so letting it answer would report "nothing older" for every busy
  // chat and dead-end scrolling up on the spot.
  if (!data.error && data.requestBefore != null && data.hasMore === false && !data.truncated) {
    const asked = chatHistoryCursor(data.requestBefore, data.requestBeforeId)
    const boundary = events.reduce((oldest, event) => {
      const row = chatHistoryCursor(event.timestamp, sub.supportsHistoryIds ? event.id : null)
      return row && row < oldest ? row : oldest
    }, asked)
    if (!sub.exhaustedBefore || boundary < sub.exhaustedBefore) sub.exhaustedBefore = boundary
  }
  // A catch-up stands in for the full newest page a reconnect used to fetch,
  // and that page always reset the continuation, so this one does too.
  if (!data.error) data.catchUp ? resetHistoryContinuation(sub) : noteHistoryContinuation(sub, data)
  for (const event of events) noteServerDelivery(sub.correlationKey || data.subId, event.id ?? event._dbId, sub.filterKey)
  sub.onEvents(events, {
    subId: data.subId,
    reason: data.reason || 'history',
    hasMore: !!data.hasMore,
    nextCursor: data.nextCursor ?? null,
    truncated: !!data.truncated,
    error: data.error || null,
  })
  return true
}

/**
 * Ask the existing subscription for the page before `before`. `window` may
 * enlarge the existing subscription page for height-driven prefetch; the
 * filter, boundary, subId and event intake remain the same paging contract.
 *
 * `before` is the boundary the CALLER derived from what it is holding — the
 * timestamp and database ID of its oldest row. It is a parameter rather than state here because
 * the buffer is the only thing that knows where the scrollback ends, and it
 * knows it without being told.
 *
 * The server's (timestamp, id) boundary is strict, so a page asked for this way is always
 * strictly older than everything on screen: it cannot return a row the panel
 * already holds, and it cannot fail to make progress.
 *
 * Pagination stays on the subscription wire: same filter, same subId, same
 * server predicate, same event intake. There is no direct history query.
 * @param {string} correlationKey
 * @param {string|null|undefined} bufferBoundary
 * @param {number|null} [window]
 */
export function requestEarlierChatHistory(correlationKey, bufferBoundary, window = null) {
  if (!correlationKey || !_send) return false
  const found = [..._subs.entries()].find(([, sub]) => sub.correlationKey === correlationKey)
  if (!found) return false
  const [subId, sub] = found
  const boundary = continuationBoundary(sub, bufferBoundary)
  if (!boundary) return false
  // Only stop at the end the server actually established. A newer buffer
  // boundary may have been made by a live-tail trim and must be refilled.
  if (sub.exhaustedBefore && boundary <= sub.exhaustedBefore) return false
  const [before, id] = boundary.split('#')
  // The boolean says the request was ISSUED, which is all its one caller uses it
  // for. Whether it was answered arrives later, on the record above.
  void sendSubscription(
    'subscribe-filter',
    {
      subId,
      filter: sub.filter,
      humanId: sub.humanId,
      humanName: sub.humanName,
      window: Math.max(1, Number(window) || sub.window),
      before,
      ...(id ? { beforeId: Number(id) } : {}),
    },
    { subId, filterKey: sub.filterKey, site: 'older-history' },
  )
  return true
}

/**
 * Where the server got to when the buffer did not move.
 *
 * The server walks matching rows newest-first, in bounded reads, and a page it
 * could not fill still reports `nextCursor`: the oldest row it EXAMINED. Every
 * row between that cursor and the boundary the page was asked about was read
 * and rejected. When such a page holds nothing — a DM buried under thousands of
 * the viewer's other rows — the buffer's boundary does not move, and asking
 * again from it re-reads the same rows forever. With an empty buffer there was
 * no boundary at all, so the panel showed nothing and could not page: Skip's
 * "no content and I can't scroll".
 *
 * So the cursor is kept, together with the boundary its chain of pages started
 * from (`anchor`), and is used only while the buffer still ends at that anchor.
 * That is the condition under which the whole range [cursor, anchor) has been
 * examined. Once the buffer moves — an older page landed rows, or a live-tail
 * trim dropped the oldest — the buffer is the fact again and the chain is
 * abandoned, so the cursor can never skip rows the panel does not hold.
 */
function noteHistoryContinuation(sub, data) {
  const asked = chatHistoryCursor(data.requestBefore, data.requestBeforeId)
  const prior = sub.continuation
  const delivered = Array.isArray(data.events) && data.events.length > 0
  // Only a page that delivered NOTHING continues by cursor. A page with rows
  // moved the buffer, and the buffer is the boundary from then on.
  if (!delivered && data.hasMore && data.nextCursor) {
    const anchor = prior && asked != null && asked === prior.cursor ? prior.anchor : asked
    sub.continuation = { anchor, cursor: chatHistoryCursor(data.nextCursor, data.nextCursorId) }
  } else if (delivered || asked != null) {
    sub.continuation = null
  }
  _continuationVersion++
  for (const listener of _continuationListeners) listener()
}

function resetHistoryContinuation(sub) {
  sub.continuation = null
  _continuationVersion++
  for (const listener of _continuationListeners) listener()
}

function continuationBoundary(sub, bufferBoundary) {
  // Older servers return timestamp-only pages and exhaustion boundaries.
  const held = (sub.supportsHistoryIds ? bufferBoundary : bufferBoundary?.split('#')[0]) || null
  const c = sub?.continuation
  if (c && c.anchor === held && (!held || c.cursor < held)) return c.cursor
  return held
}

let _continuationVersion = 0
const _continuationListeners = new Set()

/**
 * The boundary an older-page request for this chat would use: the buffer's
 * oldest row, or the server's cursor while that row has not moved. A panel
 * renders from this so the arrival of a page that held nothing still re-arms
 * its scroll-up request.
 * @param {string|null|undefined} correlationKey
 * @param {string|null|undefined} bufferBoundary
 */
export function chatHistoryBoundary(correlationKey, bufferBoundary) {
  if (!correlationKey) return bufferBoundary || null
  for (const sub of _subs.values()) {
    if (sub.correlationKey === correlationKey) return continuationBoundary(sub, bufferBoundary)
  }
  return bufferBoundary || null
}

/** useSyncExternalStore pair: changes whenever a history page is answered. */
export function subscribeChatHistoryContinuation(listener) {
  _continuationListeners.add(listener)
  return () => { _continuationListeners.delete(listener) }
}
export function chatHistoryContinuationVersion() { return _continuationVersion }

/**
 * Re-send subscriptions whose identity has changed.
 *
 * Identity resolves ASYNCHRONOUSLY. A panel that subscribes before it lands
 * sends humanId: null, and `dm:` filters can then never match, because
 * isDmWithTarget requires knowing which participant is the human. Nothing
 * re-read identity afterwards, so that subscription stayed dead for the life of
 * the tab.
 *
 * This is the same defect as getShapeVisibility capturing getHumanId() once —
 * diagnosed earlier tonight, then reproduced here. Async identity read at setup
 * and never revisited is apparently the standing trap in this codebase.
 */
export function refreshChatSubscriptionIdentity(humanId, humanName) {
  const attempts = []
  for (const [subId, sub] of _subs) {
    if (sub.humanId === humanId && sub.humanName === humanName) continue
    sub.humanId = humanId
    sub.humanName = humanName
    if (!_send) continue
    attempts.push(attempt(subId, sub, { humanId, humanName }, 'identity'))
  }
  if (!attempts.length) return Promise.resolve(null)
  return settle(attempts).then(tally => {
    log.metric(NS, 'identity resubscribe settled', { ...tally, humanId })
    return tally
  })
}

/** One `subscribe-filter` for an existing subscription, tagged with its outcome. */
function attempt(subId, sub, { humanId = sub.humanId, humanName = sub.humanName, catchUp = null } = {}, site) {
  return sendSubscription(
    'subscribe-filter',
    { subId, filter: sub.filter, humanId, humanName, window: sub.window, ...(catchUp || {}) },
    { subId, filterKey: sub.filterKey, site },
  ).then(ok => ({ subId, ok }))
}

/**
 * Wait for a batch of subscribes to be answered and count what happened.
 *
 * The tally is emitted when the ANSWER is known, not when the question is asked,
 * so it lands up to one request-idle timeout after the reconnect. That lateness
 * is the point. Until now this batch reported `count: N` the instant the sends
 * were issued — a number that could not be wrong, because it counted intentions.
 * On 2026-08-12 a tab logged its optimistic count and the three `fleet-transport`
 * timeouts that contradicted it arrived 45 seconds later in a different
 * namespace, carrying no subId, with nothing to join them by.
 *
 * A tally is kept at all — rather than only recording failures — because this
 * codebase has already paid for the alternative. `chat-freeze-probe.mjs` added
 * its census because transition-only telemetry "is indistinguishable from an
 * instrument that isn't running", and on 2026-08-12 a probe whose high-water
 * mark had read 0 since July was read as evidence for eleven minutes.
 */
function settle(attempts) {
  return Promise.all(attempts).then(results => {
    const failed = results.filter(r => !r.ok)
    return {
      attempted: results.length,
      acknowledged: results.length - failed.length,
      failed: failed.length,
      failedSubIds: failed.map(r => r.subId),
    }
  })
}

/**
 * Re-send every live subscription. For use after a reconnect.
 *
 * A subscription whose buffer holds rows also sends the newest one it holds
 * (`newestHeld(correlationKey)`) and the boot it last heard from. When the
 * server has restarted since, it answers with only the rows after that one
 * instead of the whole window again -- every open panel re-reading its full
 * window at once is the burst that filled the search pool on each restart.
 * Without a held row or a known boot, the full window is fetched as before.
 *
 * Resolves to the settled tally, or null if there was nothing to send. The
 * caller logs it; see settle() for why it is worth waiting for.
 */
export function resubscribeAll({ newestHeld = () => null } = {}) {
  if (!_send) return Promise.resolve(null)
  const attempts = []
  for (const [subId, sub] of _subs) {
    const after = _serverBootId === null ? null
      : sub.newestHeld ? sub.newestHeld()
        : sub.correlationKey ? newestHeld(sub.correlationKey) : null
    const catchUp = after ? { after, afterBootId: _serverBootId } : null
    attempts.push(attempt(subId, sub, { catchUp }, 'reconnect'))
  }
  if (!attempts.length) return Promise.resolve(null)
  return settle(attempts)
}

/**
 * Is there a live subscription for this correlation key?
 *
 * The equivalence comparator needs this. While a panel is viewport-culled its
 * subscription is gone but `fanoutEventToBuffers` keeps running, so recording a
 * client verdict would produce a `server-missed` disagreement for every event
 * during every scroll — and `server-missed` is the direction reported
 * unthrottled precisely because it has no benign explanation. Culling would hand
 * it one and make the signal worthless. So: no subscription, no comparison.
 */
export function hasChatSubscription(correlationKey) {
  if (!correlationKey) return false
  for (const sub of _subs.values()) if (sub.correlationKey === correlationKey) return true
  return false
}

/** Diagnostics only. */
export function chatSubscriptionCount() { return _subs.size }
