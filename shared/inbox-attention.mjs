export const INBOX_STATUSES = ['available', 'busy', 'dnd']
// 'oh fuck' is Skip's name for it and it is kept deliberately: it names the
// moment rather than the data. A view called `urgent` drifts into meaning
// `recent`, which is the thing this one must not become.
//
// The recent-end view -- "then have a view that you don't have to read to the
// end" -- selects a bounded unread window at the new end and presents it in
// historical order. It is separate from `default`, whose oldest-first order
// remains unchanged. The threaded view is still unbuilt; its design is written
// up with his words and constraints in
// scratch/threaded-inbox-view-design-2026-08-09.md.
export const INBOX_VIEWS = ['default', 'recent', 'review', 'monitoring', 'current-task', 'all', 'oh fuck']
export const MESSAGE_PRIORITIES = ['normal', 'important', 'urgent']
export const DELIVERY_CHANNELS = ['channel', 'tmux']
export const DEFAULT_SUBSCRIPTION_BATCH_MS = 5 * 60 * 1000

export function normalizeInboxStatus(status) {
  const s = String(status || 'available').trim().toLowerCase()
  return INBOX_STATUSES.includes(s) ? s : 'available'
}

export function validateInboxStatus(status) {
  const s = String(status || '').trim().toLowerCase()
  return INBOX_STATUSES.includes(s) ? s : null
}

export function normalizeInboxView(view) {
  const v = String(view || 'default').trim().toLowerCase()
  return INBOX_VIEWS.includes(v) ? v : 'default'
}

export function validateInboxView(view) {
  const v = String(view || '').trim().toLowerCase()
  return INBOX_VIEWS.includes(v) ? v : null
}

export function normalizeMessagePriority(priority) {
  const p = String(priority || 'normal').trim().toLowerCase()
  return MESSAGE_PRIORITIES.includes(p) ? p : 'normal'
}

export function validateDeliveryChannel(channel) {
  const c = String(channel || '').trim().toLowerCase()
  return DELIVERY_CHANNELS.includes(c) ? c : null
}

export function normalizeDeliveryChannel(channel) {
  const c = String(channel || 'channel').trim().toLowerCase()
  return DELIVERY_CHANNELS.includes(c) ? c : 'channel'
}

export function parsePriorityPhrase(text) {
  const s = String(text || '').toLowerCase()
  if (/\bthis\s+is\s+urgent\b/.test(s)) return 'urgent'
  if (/\bthis\s+is\s+important\b/.test(s)) return 'important'
  return null
}

// A bare number is rejected rather than assumed. `batch(15)` used to mean
// fifteen MINUTES, so an agent that meant seconds got a window sixty times too
// long and nothing said so — and the failure is invisible, because a batch that
// arrives late looks exactly like a batch that has not arrived yet. Skip asked
// for a live transcript subscription at `batch(15s)` on 7/31 and named the
// error himself: "15 what?"
export function batchUnitMissing(policy) {
  const match = String(policy || '').trim().match(/^batch\((.+)\)$/i)
  if (!match) return null
  const spec = match[1].trim().toLowerCase()
  const bare = spec.match(/^(\d+(?:\.\d+)?)$/)
  return bare ? bare[1] : null
}

// The unit-bearing duration grammar, on its own so there is one of it.
//
// Shared by batch windows and configured broker durations. Separate parsers
// let the unit rule be enforced in one place and not the other — and the rule is
// the point: the unit is part of the value, so a bare `5` is an error rather
// than a default in some unit the reader has to guess.
//
// Returns null for anything it does not recognise, including a bare number.
// Callers decide whether that is an error; this does not guess.
export function parseDurationMs(spec) {
  const s = String(spec ?? '').trim().toLowerCase()
  if (!s) return null
  const duration = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/)
  if (!duration) return null
  const value = Number(duration[1])
  if (!Number.isFinite(value) || value <= 0) return null
  const unit = duration[2]
  const scale = unit === 'ms' ? 1
    : ['s', 'sec', 'secs', 'second', 'seconds'].includes(unit) ? 1000
      : ['h', 'hr', 'hrs', 'hour', 'hours'].includes(unit) ? 60 * 60 * 1000
        : 60 * 1000
  const ms = Math.round(value * scale)
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

export function parseBatchWindowMs(policy, { defaultMs = DEFAULT_SUBSCRIPTION_BATCH_MS } = {}) {
  const match = String(policy || '').trim().match(/^batch\((.+)\)$/i)
  if (!match) return null
  const spec = match[1].trim().toLowerCase()
  if (!spec) return null
  if (spec === 'default') return defaultMs
  return parseDurationMs(spec)
}

export function decideSubscriptionDelivery({ policy, priority, now = Date.now() } = {}) {
  const p = String(policy || 'immediate').trim()
  if (normalizeMessagePriority(priority) === 'urgent') {
    return { delivery: 'notified', wokeRecipient: 'yes', notifyBy: null }
  }
  if (p === 'immediate') return { delivery: 'notified', wokeRecipient: 'yes', notifyBy: null }
  if (p === 'hold') return { delivery: 'queued', wokeRecipient: 'no', notifyBy: null }
  const batchWindowMs = parseBatchWindowMs(p)
  if (batchWindowMs != null) {
    return { delivery: 'batched', wokeRecipient: 'not_yet', notifyBy: new Date(now + batchWindowMs).toISOString() }
  }
  return null
}

export function promptestSubscriptionDelivery(current, candidate) {
  if (!current) return candidate
  const rank = { queued: 0, batched: 1, notified: 2 }
  const currentRank = rank[current.delivery] ?? -1
  const candidateRank = rank[candidate.delivery] ?? -1
  if (candidateRank !== currentRank) return candidateRank > currentRank ? candidate : current
  if (candidate.delivery !== 'batched') return current
  const currentAt = Date.parse(current.notifyBy || '')
  const candidateAt = Date.parse(candidate.notifyBy || '')
  return Number.isFinite(candidateAt) && (!Number.isFinite(currentAt) || candidateAt < currentAt)
    ? candidate
    : current
}

export function pendingWakeTerms(wakeRequest) {
  const confirmation = wakeRequest.daemon_connected ? 'daemon confirmation pending' : 'queued for the disconnected daemon'
  return `Recipient is hibernating; notification queued; automatic wake requested at ${wakeRequest.requested_at} (${confirmation}). Delivery is pending`
}

// Why an accepted notification has not reached the recipient, when the broker
// took it and then observed a channel symptom. It was published to the
// recipient's durable consumer (server/lib/fleet-broker.mjs
// `notifyConsumerConfig`: explicit acknowledgment, deliver all, unlimited
// redelivery), so `no-channel` means the notice waits on the broker for a
// reader, not that it has nowhere to go. `mcpConnected` (the recipient holds an
// open fleet socket) separates an MCP that is away from one that is connected
// and whose reader is not pulling. The server cannot tell why it is not: it may
// not have bound yet (the consumer is created just before the first
// notification, and a Claude MCP starts its reader after its tools are listed)
// or it may have closed. So the text states only what was observed.
export function channelSymptomTerms({ symptom, observedAt, mcpConnected, heldFor }) {
  const observed = `broker observed ${symptom} at ${observedAt}`
  if (symptom !== 'no-channel') return `recipient's channel is not acknowledging notifications (${observed})`
  const held = `the notification is held on the broker${heldFor ? ` for up to ${heldFor}` : ''}`
  return mcpConnected
    ? `recipient's MCP is connected but its notification reader is not pulling; ${held} until the reader binds (${observed})`
    : `recipient's MCP is not connected; ${held} and delivered when it reconnects (${observed})`
}

export function formatAttentionReceipt({ recipientLabel, status, tag, priority, delivery, notifyBy, notificationPolicy, reason, recipientDead, wake_request }) {
  // A dead recipient's inbox status is the presence it last set while alive
  // (or the 'available' default) — stale either way, and "Available" beside
  // "is dead" reads as a contradiction. The sentence below already names
  // death, so the bracket is omitted rather than replaced.
  const label = recipientDead
    ? `${recipientLabel || 'recipient'}`
    : notificationPolicy
      ? `${recipientLabel || 'recipient'} [${notificationPolicy}]`
      : `${recipientLabel || 'recipient'} [${normalizeInboxStatus(status)}${tag ? ` (${tag})` : ''}]`
  const p = normalizeMessagePriority(priority)
  // "Notified" was a completed-action verb for something that has not happened.
  // Everything this function is given is pre-delivery: `delivery` is the policy
  // decision from decideSubscriptionDelivery, `status` is the recipient's inbox
  // state, and the channel is their *configured* preference. The server's own
  // trace at this moment says `status: 'stored'`. Nothing here is evidence the
  // message reached anyone, and on 2026-08-08 an agent was told
  // "Notified skip [available]" for a message Skip never received. The other
  // branches below already say Queued/Batched/Held and were never the problem.
  if (delivery === 'notified') return `Notify queued for ${label}${p === 'normal' ? '' : ` as ${p}`}.`
  if (delivery === 'accepted' && wake_request && !recipientDead) {
    return `Accepted for ${label}. ${pendingWakeTerms(wake_request)}.`
  }
  if (delivery === 'accepted') return `Accepted for ${label}. It was not delivered${reason ? `: ${reason}` : ''}.`
  if (delivery === 'batched') {
    const when = notifyBy ? ` This will be delivered by ${new Date(notifyBy).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : ''
    return `Batched for ${label}.${when}\nSay "this is urgent" if it should interrupt now.`
  }
  if (notificationPolicy === 'hold') {
    return `Held for ${label}. It did not wake them.\nSay "this is urgent" if it should interrupt now.`
  }
  if (normalizeInboxStatus(status) === 'dnd') {
    return `Queued for ${label}. It did not wake them.\nSay "this is urgent" if it should interrupt.`
  }
  return `Queued for ${label}. It did not wake them.\nSay "this is important" if it should interrupt.`
}
