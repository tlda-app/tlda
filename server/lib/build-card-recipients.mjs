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
// card whose cause could not be identified. It is whoever holds this label,
// not a name: on 2026-11-11 app-pm was renamed app-ops and the name went to a
// different agent, so everything addressed to "app-pm" reached a PM.
export const APP_LANE_LABEL = 'on-call'

// The label's live holders. None means nobody: the caller logs instead.
export function appLaneAgentIds(agents) {
  return (agents || [])
    .filter(agent => agent && !agent.dead && !agent.human
      && Array.isArray(agent.labels) && agent.labels.includes(APP_LANE_LABEL) && !agent.labels.includes('bot'))
    .map(agent => agent.id)
}

export async function appLaneAgentIdsFromStore(fleetStore) {
  return appLaneAgentIds(await fleetStore.getAliveAgents())
}

//
// A person's save is not theirs to hear about either: guidance, app section,
// "An agent's build error ... is never shown or sent to him". A browser edit
// by a person goes to the agents working on the project, like a save with no
// saver, but it is attributed, so the app lane is not told.
export function buildCardRecipients({ subscribers = [], diagnostic = false, editedBy = null, editorIsHuman = false, projectAgentIds = [] } = {}) {
  const recipients = new Set(subscribers
    .filter(agent => agent?.id && !agent.dead && !(diagnostic && agent.human))
    .map(agent => agent.id))
  if (editedBy && !editorIsHuman) recipients.add(editedBy)
  else for (const id of projectAgentIds) if (id) recipients.add(id)
  return [...recipients]
}

// An agent works on a project when its working directory is that project's own
// directory (`_projects/<project>`, or a checkout named for it) or inside it.
// The same reading as the search tool's `project` filter: a cwd path or a
// project basename.
export function agentWorksOnProject(cwd, project) {
  if (!cwd || !project) return false
  const parts = String(cwd).split('/').filter(Boolean)
  return parts.includes(project)
}

// Awake, not human, working on the project. A hibernating agent is not
// working on anything now, and a card would wake it.
export function projectAgentIds(agents, project) {
  return (agents || [])
    .filter(agent => agent && !agent.human && !agent.dead && agent.runtime_status === 'awake' && agentWorksOnProject(agent.cwd, project))
    .map(agent => agent.id)
}

// The awake agents working on a project, read from the fleet store. The store
// client answers asynchronously; 9fc8d0881 passed its Promise straight to
// projectAgentIds, which threw, and every card with no saver was lost.
export async function workingAgentIdsFromStore(fleetStore, project) {
  return projectAgentIds(await fleetStore.getAliveAgents(), project)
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
