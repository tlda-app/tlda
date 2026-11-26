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
import { workingAgentLookup, reportWorkingAgentLookup, tellAppLaneSafely } from './build-card-recipients.mjs'

export const SYNC_WARNING_DEDUP_MS = 5 * 60 * 1000

// Slot identity for a daemon warning: the warning name plus the stable cause,
// so repeats of the identical failure share one counted chat while a changed
// cause opens a new one. An rpc deadline error carries per-request volatile
// bits (request id, deadline and timeout timestamps) that would otherwise
// make every repeat a new condition; the rpc type is the failure. Anything
// else coalesces on the message as written — a new volatile shape shows as
// repeat chats (today's behavior) rather than aliasing distinct failures
// into one count.
const RPC_TIMEOUT = /^daemon request timed out: (\S+)/
export function daemonWarningSlot(warning, message) {
  const name = warning || 'unnamed'
  const text = message == null ? '' : String(message)
  const timeout = RPC_TIMEOUT.exec(text)
  const cause = timeout ? `rpc-timeout:${timeout[1]}` : text
  return { keySuffix: `|warning|${name}|${cause}`, condition: `${name}|${cause}` }
}

export function createSyncWarningNotices({ fleetStore, sendDaemonEphemeral, daemonless = () => false, tellAppLane = async () => null, broadcastEvent = () => {}, now = Date.now }) {
  // key → { eventIds, count, lastSeen, baseText, condition }
  const slots = new Map()
  // Projects this process knows have no uncleared standing chat: it looked, or
  // cleared one, and has said no standing condition since. daemon-sync-ok
  // arrives on every equal-tree settle, so without this each would read the
  // store; with it a project is read once per process until a standing notice.
  const noStanding = new Set()

  // One slot per key, so the ×N counter counts repeats of the warning however
  // its recipients change.
  async function tell(key, send, baseText, condition = baseText) {
    const at = now()
    const existing = slots.get(key)
    if (existing && existing.condition === condition && (at - existing.lastSeen) < SYNC_WARNING_DEDUP_MS) {
      existing.count++
      existing.lastSeen = at
      const updatedText = `${existing.baseText} (×${existing.count})`
      for (const eventId of existing.eventIds) {
        await fleetStore?.updateEventText(eventId, updatedText)
        broadcastEvent('event-update', { id: eventId, text: updatedText })
      }
      return
    }
    const eventIds = await send()
    if (eventIds.length) slots.set(key, { eventIds, count: 1, lastSeen: at, baseText, condition })
  }

  // `standing` names a condition that stays true until it changes or clears
  // (a checkout parked off its work branch). It is said once per state: the
  // newest stored chat that said it is the record, so neither a daemon
  // restart nor a server restart says it again. A recovery (`clearStanding`)
  // or a different condition is a new state.
  async function publish({ project, baseText, metadataType, severity, keySuffix = '', actor = null, standing = null, condition = null }, onReport) {
    if (standing && project) {
      const told = await fleetStore?.getLatestStandingSyncWarning?.(project)
      if (told?.metadata?.standing === standing && !told.metadata.standingCleared) return
    }
    if (standing && project) noStanding.delete(project)
    // Refusal cards share the standing decision. The chat's five-minute
    // repeat counter below applies only to chat.
    onReport?.()
    const metadata = { type: metadataType, docName: project, severity, ...(standing ? { standing } : {}) }
    const key = `${project || ''}${keySuffix}`
    // The match identity: the stable condition when the caller names one
    // (daemon warnings), else the text itself, as before.
    const match = condition ?? baseText
    const saver = actor ? await fleetStore?.findAgent(actor) : null
    const saverId = saver && !saver.human && !saver.dead ? saver.id : null
    // The saver has its own slot, so a second saver refused for the same
    // reason is told too, not folded into the first one's count.
    if (saverId) {
      await tell(`${key}|actor:${saverId}`, async () => {
        const event = await fleetStore?.share?.({ type: 'chat', from: 'fleet:tlda', to: saverId, text: baseText, metadata })
        return event ? [event.id] : []
      }, baseText, match)
    }

    const lookup = project && fleetStore ? await workingAgentLookup(fleetStore, project, sendDaemonEphemeral, { daemonless }) : { agentIds: [], incomplete: [] }
    const working = lookup.agentIds
    if (working.length) {
      const recipients = []
      for (const name of working) {
        const to = name.startsWith('fleet:') ? name : (await fleetStore?.findAgent(name))?.id
        if (to && to !== saverId) recipients.push(to)
      }
      if (recipients.length) await tell(key, async () => {
        const eventIds = []
        for (const to of recipients) {
          const event = await fleetStore?.share?.({ type: 'chat', from: 'fleet:tlda', to, text: baseText, metadata })
          if (event) eventIds.push(event.id)
        }
        return eventIds
      }, baseText, match)
    } else {
      await tell(key, async () => (await tellAppLaneSafely(tellAppLane, baseText, metadata))?.event_ids || [], baseText, match)
    }
    await reportWorkingAgentLookup((text, metadata, condition) => tell(`${key}|lookup`,
      async () => (await tellAppLane(text, metadata))?.event_ids || [],
      text, JSON.stringify([baseText, condition])), project, lookup)
  }

  // The project's sync state may have changed: a standing condition told
  // before is no longer the current one, so its next occurrence is told.
  async function clearStanding(project) {
    if (!project || noStanding.has(project)) return
    const told = await fleetStore?.getLatestStandingSyncWarning?.(project)
    if (told && !told.metadata?.standingCleared) await fleetStore.updateEventMetadata(told.id, { standingCleared: new Date(now()).toISOString() })
    noStanding.add(project)
  }

  return { publish, clearStanding, slots }
}
