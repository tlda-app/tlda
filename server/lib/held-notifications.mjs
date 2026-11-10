import { randomUUID } from 'node:crypto'

// A notification the broker did not take is held here, in memory, and sent
// again through `wake` once the broker is back (its reconnect, or the retry
// tick), so a sleeping recipient is still woken. Bounded: at most `maxEntries`
// at once, each for `maxAgeMs` from when it was first held. A notification given
// up, or lost with a server restart, leaves its message accepted and unread in
// the inbox, and the event's delivery record says so; `notified` is recorded
// only once the broker has acknowledged the publish.
//
// A release that fails holds the notification again through the same path
// (`wake` -> requestWake -> hold); `wake` is handed the first hold time, which
// that hold keeps, so neither the age limit nor `held_since` restarts on each
// failed retry.
//
// The sender's `chat` result states these terms (`heldNotificationTerms`), so
// the sender is told only when they fail: `tellSender` on a give-up. A release
// is the promised outcome and sends nothing; one receipt per held message after
// an outage would be hundreds.
export const HELD_NOTIFICATION_RETRY_MS = 15_000
export const HELD_NOTIFICATION_MAX_AGE_MS = 6 * 60 * 60 * 1000

export function heldNotificationTerms(heldSince, cause) {
  return `notification held since ${heldSince}: the broker did not take it (${cause}). It is sent again when the broker reconnects and every ${HELD_NOTIFICATION_RETRY_MS / 1000} s for up to ${HELD_NOTIFICATION_MAX_AGE_MS / 3_600_000} hours; you are told only if it is given up`
}

export function createHeldNotifications({
  keyFor,
  connected,
  wake,
  onGivenUp = async () => {},
  onReleased = async () => {},
  onNotReleased = async () => {},
  tellSender = async () => {},
  maxEntries = 10_000,
  maxAgeMs = HELD_NOTIFICATION_MAX_AGE_MS,
  now = () => Date.now(),
}) {
  const held = new Map()
  let releasing = false

  function hold({ agentId, text, asker, traceId, source, reason, heldSince = null }) {
    const key = keyFor(agentId, source) || `held:${agentId}:${randomUUID()}`
    const existing = held.get(key)
    if (!existing && held.size >= maxEntries) {
      return { held: false, refused: `${held.size} notifications already held, the most this server keeps` }
    }
    const heldAt = existing?.heldAt || heldSince || new Date(now()).toISOString()
    held.set(key, { agentId, text, asker, traceId, source, heldAt, reason })
    return { held: true, heldAt }
  }

  async function release(trigger) {
    if (releasing || !held.size || !connected()) return
    releasing = true
    try {
      for (const [key, item] of [...held]) {
        if (!connected()) break
        held.delete(key)
        const ageMs = now() - Date.parse(item.heldAt)
        if (ageMs > maxAgeMs) {
          await onGivenUp(item, ageMs)
          if (item.asker && item.asker !== item.agentId) {
            const message = item.source?.sourceEventId ? `Your message ${item.source.sourceEventId}` : 'A message you sent'
            await tellSender({ to: item.asker, item, text: `${message} to ${item.agentId} was not delivered: the broker did not take its notification from ${item.heldAt} for ${Math.round(ageMs / 60000)} minutes (${item.reason}), and it is no longer retried. It is in their inbox, unread until they next read it.` })
          }
          continue
        }
        const result = await wake(item, { heldSince: item.heldAt })
        if (result?.status === 'notification-held') break
        if (result?.ok) await onReleased(item, result, trigger)
        else await onNotReleased(item, result, trigger)
      }
    } finally {
      releasing = false
    }
  }

  return { hold, release, size: () => held.size, entries: () => [...held.values()] }
}
