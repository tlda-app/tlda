import type { ParticipantResolver } from './participant-resolver'

// Groups the inbox's chat events into one thread per correspondent, and counts
// each thread's unread messages: messages to me with `read` not true, the same
// test markThreadRead uses to decide what opening the thread marks read. `read`
// is this reader's own state on history rows and false on a live arrival.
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
      if (toMe && ev.read !== true) unreadByPartner.set(partner, (unreadByPartner.get(partner) || 0) + 1)
    }
  }
  return { byPartner, unreadByPartner }
}
