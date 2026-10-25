import type { ParticipantResolver } from './participant-resolver'

// Whether a message to me is unread BY ME. `read` is my own state on history
// rows, but on the update the server pushes after a read receipt it means
// "every recipient has read it", so a group message would stay unread for me
// until everyone had read it. `readers` lists who has read the row on every
// row the server resolves, so my own read shows there either way.
export function isUnreadForMe(ev: any, myId: string): boolean {
  if (ev.read === true) return false
  return !(Array.isArray(ev.readers) && ev.readers.includes(myId))
}

// Groups the inbox's chat events into one thread per correspondent, and counts
// each thread's unread messages to me, by the same test markThreadRead uses to
// decide what opening the thread marks read.
export function inboxThreadBuckets(events: any[], resolveParticipant: ParticipantResolver, myId: string) {
  const byPartner = new Map<string, any[]>()
  const unreadByPartner = new Map<string, number>()
  for (const ev of events) {
    if (ev.type !== 'chat') continue
    const from = resolveParticipant(ev.from || ev.from_id || ev.agent)
    // A recipient that resolves to no known agent is dropped, not threaded
    // under a null partner.
    const recipients = (Array.isArray(ev.recipients) ? ev.recipients : [])
      .map((id: string) => resolveParticipant(id))
      .filter((id: string | null): id is string => !!id)
    // Determine the non-me parties. A group message has several, and belongs
    // in the thread of each of them.
    let partners: string[] = []
    const toMe = recipients.includes(myId)
    if (toMe) partners = from ? [from] : []
    else if (from === myId) partners = recipients
    else continue // no side is me (shouldn't happen given the filter)
    for (const partner of partners) {
      if (!partner || partner === myId) continue
      if (!byPartner.has(partner)) byPartner.set(partner, [])
      byPartner.get(partner)!.push(ev)
      if (toMe && isUnreadForMe(ev, myId)) unreadByPartner.set(partner, (unreadByPartner.get(partner) || 0) + 1)
    }
  }
  return { byPartner, unreadByPartner }
}

// Whether older inbox history remains unloaded, after one subscription
// callback. Only a history page carries the server's end-of-history answer
// (`hasMore`, false once its read of the source ran short); a live arrival or an
// update says nothing about older history and leaves the previous answer. A
// history page that failed or came back truncated may be incomplete, so it
// counts as older history remaining.
export function olderHistoryUnloaded(
  previous: boolean,
  meta: { hasMore?: boolean, error?: string | null, truncated?: boolean } | null | undefined,
): boolean {
  if (!meta || !('hasMore' in meta)) return previous
  if (meta.error || meta.truncated) return true
  return meta.hasMore === true
}
