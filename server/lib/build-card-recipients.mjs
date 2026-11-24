import { isRuntimeAwake } from '../../shared/fleet-runtime-status.mjs'

// Who a build card is addressed to.
//
// The agent whose save produced the build, and anyone subscribed to the
// project. Never an owner address: Skip, 2026-11-10 (chat#10294406-10294410),
// "Why is anything getting sent to an owner address?" / "I do not wanna be
// informed about an agent's fucking build error." That reverses his 2026-09-12
// "I am fine being an addressee".
//
// When no saver was identified, the card goes to the agents working on that
// project; the app lane gets only the defect that the saver could not be
// identified (guidance, app section: "routed to the agent that caused it, or,
// when that agent can't be identified, to the agents working on that project
// ... The app lane gets only the defect that the cause could not be
// identified").
// The app lane: the one address for a defect of the system itself, and for a
// card whose cause could not be identified. Notices are chats addressed to
// this label, so the chat path decides who holds it: on 2026-11-11 app-pm was
// renamed app-ops and the name went to a different agent, so everything
// addressed to "app-pm" reached a PM.
export const APP_LANE_LABEL = 'on-call'
export const APP_LANE_ADDRESS = 'on-call & !human & !bot'

//
// A person's save is not theirs to hear about either: guidance, app section,
// "An agent's build error ... is never shown or sent to him". A browser edit
// by a person goes to the agents working on the project, like a save with no
// saver, but it is attributed, so the app lane is not told.
//
// A paper (a LaTeX project) has no such fallback: a save nobody is credited
// with goes to its subscribers only. Every agent near a paper is not its
// author, and a card that reaches all of them reaches none of them.
export function buildCardRecipients({ subscribers = [], diagnostic = false, editedBy = null, editorIsHuman = false, projectAgentIds = [], paper = false } = {}) {
  const recipients = new Set(subscribers
    .filter(agent => agent?.id && !agent.dead && !(diagnostic && agent.human))
    .map(agent => agent.id))
  if (editedBy && !editorIsHuman) recipients.add(editedBy)
  else if (fallsBackToProjectAgents({ editedBy, editorIsHuman, paper })) for (const id of projectAgentIds) if (id) recipients.add(id)
  return [...recipients]
}

// Whether a card also goes to the agents working on the project: a person's
// save always, an unattributed save unless the project is a paper.
export function fallsBackToProjectAgents({ editedBy = null, editorIsHuman = false, paper = false } = {}) {
  return editedBy ? !!editorIsHuman : !paper
}

// Runtime belongs to the server; bound directories belong to each daemon.
// An incomplete lookup retains confirmed matches but cannot establish absence.
// A seat on a daemonless route (a cloud machine) has no daemon to ask and no
// locally bound directory, so it is not a candidate rather than a failure.
export async function workingAgentLookup(fleetStore, project, sendDaemonEphemeral, { daemonless = () => false } = {}) {
  const result = { agentIds: [], incomplete: [], observedAt: new Date().toISOString() }
  const fail = (agentId, daemonKey, reason) => result.incomplete.push({ agentId, daemonKey, reason })
  let agents
  try {
    agents = await fleetStore.getAliveAgents()
    if (!Array.isArray(agents)) throw new Error('invalid fleet roster reply')
  } catch (error) {
    fail(null, null, `fleet roster unavailable: ${error.message}`)
    return result
  }
  const groups = new Map()
  for (const agent of agents) {
    if (!agent?.id || agent.human || agent.dead) continue
    const key = agent.route_daemon_key
    try { if (!isRuntimeAwake(agent)) continue } catch (error) {
      fail(agent.id, key || null, `invalid runtime status: ${error.message}`)
      continue
    }
    if (typeof key !== 'string' || !key) {
      fail(agent.id, null, 'daemon route unavailable')
      continue
    }
    if (daemonless(key)) continue
    if (!groups.has(key)) groups.set(key, new Set())
    groups.get(key).add(agent.id)
  }
  await Promise.all([...groups].map(async ([daemonKey, ids]) => {
    let reply
    try {
      reply = await sendDaemonEphemeral(daemonKey, 'project-working-agents',
        { project, agent_ids: [...ids] }, { timeoutMs: 5000 })
      if (!Array.isArray(reply?.outcomes)) throw new Error('invalid working-agent reply: outcomes missing')
    } catch (error) {
      for (const id of ids) fail(id, daemonKey, error.message)
      return
    }
    const rows = new Map()
    for (const row of reply.outcomes) {
      if (!row || !ids.has(row.agentId)) {
        fail(null, daemonKey, 'working-agent reply contains an unrequested or invalid candidate')
        continue
      }
      if (!rows.has(row.agentId)) rows.set(row.agentId, [])
      rows.get(row.agentId).push(row)
    }
    for (const id of ids) {
      const outcomes = rows.get(id)
      if (outcomes?.length !== 1) {
        fail(id, daemonKey, outcomes ? 'duplicate candidate outcome' : 'candidate outcome missing')
        continue
      }
      const row = outcomes[0]
      if (row.outcome === 'match') result.agentIds.push(id)
      else if (row.outcome === 'unresolved' && typeof row.reason === 'string' && row.reason) fail(id, daemonKey, row.reason)
      else if (row.outcome !== 'nonmatch') fail(id, daemonKey, 'invalid candidate outcome')
    }
  }))
  return result
}

export async function tellAppLaneSafely(tellAppLane, text, metadata) {
  try { return await tellAppLane(text, metadata) } catch (error) {
    console.warn(`[working-agents] app-lane report failed: ${error.message}; ${text}`)
    return null
  }
}

export async function reportWorkingAgentLookup(tellAppLane, project, lookup) {
  if (!lookup.incomplete.length) return
  const failures = lookup.incomplete.map(({ agentId, daemonKey, reason }) =>
    `${agentId || 'candidate lookup'} on ${daemonKey || 'unavailable route'}: ${reason}`).join('; ')
  // The sync notice mechanism compares conditions, not observation times or
  // the completion order of concurrent daemon replies. Keep the first report's
  // timestamp in its visible text while repeat observations increment its count.
  const condition = JSON.stringify([
    [...lookup.agentIds].sort(),
    lookup.incomplete.map(({ agentId, daemonKey, reason }) => JSON.stringify([agentId, daemonKey, reason])).sort(),
  ])
  const text = `Working-agent recipient lookup for ${project} was incomplete at ${lookup.observedAt}: ${failures}. `
    + `${lookup.agentIds.length} working agent(s) were confirmed; other project workers could not be determined. Known recipients retain their cards.`
  const metadata = { type: 'working_agent_lookup_incomplete', name: project, ...lookup }
  await tellAppLaneSafely(() => tellAppLane(text, metadata, condition), text, metadata)
}

// The app lane hears that a project's saves go unattributed, not every card:
// once per project per window.
export function createUnattributedNotice({ windowMs = 6 * 60 * 60 * 1000, now = () => Date.now() } = {}) {
  const last = new Map()
  return project => {
    const at = now()
    const prior = last.get(project)
    if (prior != null && at - prior < windowMs) return false
    last.set(project, at)
    return true
  }
}
