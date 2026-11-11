// A daemon's sync error, said in chat to whoever has to act on it.
//
// The error is the system's, not a person's: the agents working on the project
// hear it, and with none working the app lane does. Never an owner address
// (Skip, 2026-11-10, chat#10294406-10294410: "Why is anything getting sent to
// an owner address?"); wildfire-plos's wrong-branch warning reached him every
// half hour for a project nobody had touched.
//
// A refused save also goes to the agent whose save it was, named by the
// refused commit's Tlda-Actor and carried by the daemon as `actor`. "Working
// on the project" is read from an agent's directory, and prec-scribe's
// checkout on 2026-11-10 had no path segment equal to its project, so the one
// notice for its 22 refused settles went to an owner address while it said
// "Both slides are in". A human actor, or a daemon that sends no actor, changes
// nothing.
import { appLaneAgentIdsFromStore, workingAgentIdsFromStore } from './build-card-recipients.mjs'

export const SYNC_WARNING_DEDUP_MS = 5 * 60 * 1000

export function createSyncWarningNotices({ fleetStore, broadcastEvent = () => {}, now = Date.now, log = console }) {
  // key → { eventIds, count, lastSeen, baseText }
  const slots = new Map()

  // One slot per key, so the ×N counter counts repeats of the warning however
  // its recipients change.
  async function tell(key, recipients, baseText, metadata) {
    const at = now()
    const existing = slots.get(key)
    if (existing && (at - existing.lastSeen) < SYNC_WARNING_DEDUP_MS) {
      existing.count++
      existing.lastSeen = at
      const updatedText = `${existing.baseText} (×${existing.count})`
      for (const eventId of existing.eventIds) {
        await fleetStore?.updateEventText(eventId, updatedText)
        broadcastEvent('event-update', { id: eventId, text: updatedText })
      }
      return
    }
    const eventIds = []
    for (const to of recipients) {
      const event = await fleetStore?.share?.({ type: 'chat', from: 'fleet:tlda', to, text: baseText, metadata })
      if (event) eventIds.push(event.id)
    }
    if (eventIds.length) slots.set(key, { eventIds, count: 1, lastSeen: at, baseText })
  }

  async function publish({ project, baseText, metadataType, severity, keySuffix = '', actor = null }) {
    const metadata = { type: metadataType, docName: project, severity }
    const key = `${project || ''}${keySuffix}`
    const saver = actor ? await fleetStore?.findAgent(actor) : null
    const saverId = saver && !saver.human && !saver.dead ? saver.id : null
    // The saver has its own slot, so a second saver refused for the same
    // reason is told too, not folded into the first one's count.
    if (saverId) await tell(`${key}|actor:${saverId}`, [saverId], baseText, metadata)

    const working = project && fleetStore ? await workingAgentIdsFromStore(fleetStore, project) : []
    const named = working.length ? working : await appLaneAgentIdsFromStore(fleetStore)
    const recipients = []
    for (const name of named) {
      const to = name.startsWith('fleet:') ? name : (await fleetStore?.findAgent(name))?.id
      if (to && to !== saverId) recipients.push(to)
    }
    if (!recipients.length) {
      if (!saverId) log.warn(`[sync-warning] nobody working on ${project || 'this project'} and nobody on call: ${baseText}`)
      return
    }
    await tell(key, recipients, baseText, metadata)
  }

  return { publish, slots }
}
