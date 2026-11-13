export type AgentPanelSort = 'priority' | 'project' | 'contact' | 'active' | 'name' | 'status'

type ActivityOrderAgent = { id: string; _band: string; _ts: number; _bandEnteredAt: number }

/** Keep equal displayed activity buckets stable until an agent enters a new one. */
export function agentPanelActivityOrder(a: ActivityOrderAgent, b: ActivityOrderAgent, direction = -1): number {
  if (a._band !== b._band) return direction * (a._ts - b._ts)
  return direction * (a._bandEnteredAt - b._bandEnteredAt) || direction * (a._ts - b._ts)
}

export function agentPanelPriorityOrder<T extends ActivityOrderAgent>(a: T, b: T,
  priority: ReadonlyMap<string, number>, contacts: ReadonlyMap<string, number>, name: (agent: T) => string,
): number {
  return (priority.get(b.id) || 0) - (priority.get(a.id) || 0)
    || (contacts.get(b.id) || 0) - (contacts.get(a.id) || 0)
    || agentPanelActivityOrder(a, b)
    || name(a).localeCompare(name(b)) || a.id.localeCompare(b.id)
}

/** The same project identity the directory's folder chip displays. */
export function fleetAgentProject(agent: any, knownProjects: readonly string[] = []): string {
  const meta = agent?.metadata || {}
  const labels: string[] = agent?.labels || []
  const cwd = String(meta.cwd || agent?.cwd || labels.find(label => label.startsWith('cwd:'))?.slice(4) || '').split('/').filter(Boolean).at(-1) || ''
  return String(meta.project || meta.doc || agent?.project ||
    labels.find(label => label.startsWith('project:'))?.slice(8) ||
    labels.find(label => knownProjects.includes(label)) ||
    (knownProjects.includes(cwd) ? cwd : '')).trim()
}

export function agentPanelPriority(agent: any, context: {
  project: string
  document: string
  documentAuthor?: string
  conversation: ReadonlySet<string>
  knownProjects: readonly string[]
}, project = fleetAgentProject(agent, context.knownProjects)): number {
  const meta = agent?.metadata || {}
  const documentMatch = !!context.document && [project, meta.document, meta.file, meta.doc].includes(context.document)
  return (context.conversation.has(agent.id) ? 4 : 0)
    + (documentMatch || context.documentAuthor === agent.id ? 2 : 0)
    + (context.project && project === context.project ? 1 : 0)
}

export type AgentPanelGroup = { key: string; title: string; agents: any[]; folded: boolean }

export function agentPanelGroups(agents: any[], options: {
  sort: AgentPanelSort
  foldProjects: boolean
  project: string
  knownProjects: readonly string[]
  priority: ReadonlyMap<string, number>
  overrides: Record<string, boolean>
  projects?: ReadonlyMap<string, string>
  parentByChildId?: ReadonlyMap<string, string>
}): AgentPanelGroup[] {
  const byId = new Map(agents.map(agent => [agent?.id, agent]))
  const resolveParentId = (agent: any): string | null => {
    if (!agent?.id) return null
    const explicit = options.parentByChildId?.get(agent.id)
    if (explicit) return explicit
    if (agent.parent_agent_id && (agent.metadata?.native_subagent === true || agent.route_present === false)) {
      return agent.parent_agent_id
    }
    return null
  }
  const rootByAgentId = new Map<string, any>()
  const familyPriority = new Map<string, number>()
  for (const agent of agents) {
    if (!agent?.id) continue
    const seen = new Set<string>()
    let curr = agent
    while (curr?.id && !seen.has(curr.id)) {
      seen.add(curr.id)
      const parentId = resolveParentId(curr)
      if (!parentId || !byId.has(parentId) || parentId === curr.id) break
      curr = byId.get(parentId)
    }
    const root = curr || agent
    rootByAgentId.set(agent.id, root)
    const ownPriority = options.priority.get(agent.id) || 0
    const prevFamilyPriority = familyPriority.get(root.id) || 0
    if (ownPriority > prevFamilyPriority || !familyPriority.has(root.id)) {
      familyPriority.set(root.id, Math.max(prevFamilyPriority, ownPriority))
    }
  }
  const groups = new Map<string, AgentPanelGroup>()
  for (const agent of agents) {
    const root = (agent?.id && rootByAgentId.get(agent.id)) || agent
    const project = options.projects?.get(root.id) ?? fleetAgentProject(root, options.knownProjects)
    const effectivePriority = familyPriority.get(root.id) ?? (options.priority.get(agent.id) || 0)
    const key = options.foldProjects ? `project:${project}`
      : options.sort === 'priority' ? (effectivePriority > 0 ? 'priority' : 'other') : 'all'
    let group = groups.get(key)
    if (!group) {
      const folded = options.foldProjects ? project !== options.project : key === 'other'
      group = { key, title: options.foldProjects ? project || 'No project' : key === 'other' ? 'Other agents' : '',
        agents: [], folded: options.overrides[key] ?? folded }
      groups.set(key, group)
    }
    group.agents.push(agent)
  }
  const result = [...groups.values()]
  if (options.foldProjects) result.sort((a, b) =>
    Number(b.key === `project:${options.project}`) - Number(a.key === `project:${options.project}`)
      || a.title.localeCompare(b.title))
  else if (options.sort === 'priority') result.sort((a, b) => Number(b.key === 'priority') - Number(a.key === 'priority'))
  return result
}

export function shouldPageMoreAgentRows(
  rowItems: readonly { type: string; folded?: boolean }[],
  lastPagedRowCount: number,
): boolean {
  const lastItem = rowItems[rowItems.length - 1]
  if (!lastItem || (lastItem.type === 'group' && lastItem.folded)) return false
  return rowItems.length !== lastPagedRowCount
}
