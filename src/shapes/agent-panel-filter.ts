export type AgentPanelFilter = {
  name: string
  model: string
  project: string
  activeSince: string
  activeUntil: string
  activeWithinMs: number
  talkedToMe: boolean
}

export const EMPTY_AGENT_PANEL_FILTER: AgentPanelFilter = {
  name: '', model: '', project: '', activeSince: '', activeUntil: '', activeWithinMs: 0, talkedToMe: false,
}

export type AgentPanelDefaultScope = 'project' | 'all'

export function defaultAgentPanelFilter(
  currentProject: string,
  scope: AgentPanelDefaultScope = 'project',
): AgentPanelFilter {
  if (scope === 'project' && currentProject) {
    return { ...EMPTY_AGENT_PANEL_FILTER, project: currentProject }
  }
  return { ...EMPTY_AGENT_PANEL_FILTER }
}

/**
 * The filter a panel opens with: the person's own stored choice when they have
 * made one, which includes a cleared filter, and otherwise the default scope.
 */
export function initialAgentPanelFilter(
  stored: Partial<AgentPanelFilter> | null | undefined,
  currentProject: string,
  scope: AgentPanelDefaultScope = 'project',
): AgentPanelFilter {
  if (stored && typeof stored === 'object') return { ...EMPTY_AGENT_PANEL_FILTER, ...stored }
  return defaultAgentPanelFilter(currentProject, scope)
}

export function isProjectOnlyFilter(filter: AgentPanelFilter, project: string): boolean {
  return !!project
    && filter.project === project
    && !filter.name
    && !filter.model
    && !filter.activeSince
    && !filter.activeUntil
    && !filter.activeWithinMs
    && !filter.talkedToMe
}

export function hasAgentPanelFilter(filter: AgentPanelFilter): boolean {
  return Object.values(filter).some(Boolean)
}

export function agentPanelFilterSummary(filter: AgentPanelFilter): string {
  return [filter.name && `name: ${filter.name}`, filter.model && `model: ${filter.model}`,
    filter.project && `project: ${filter.project} + descendants`,
    filter.activeWithinMs && `active in the last ${filter.activeWithinMs === 3600000 ? 'hour' : filter.activeWithinMs === 86400000 ? 'day' : 'week'}`,
    filter.activeSince && `active since ${new Date(filter.activeSince).toLocaleString()}`,
    filter.activeUntil && `until ${new Date(filter.activeUntil).toLocaleString()}`,
    filter.talkedToMe && 'talked to me'].filter(Boolean).join(' · ')
}

export function agentPanelFilterQuery(filter: AgentPanelFilter, userId: string, showDead: boolean, now = Date.now()): URLSearchParams {
  const terms: string[] = []
  for (const [prefix, value] of [['', filter.name], ['model:', filter.model]]) {
    if (!value) continue
    if (/[\s&|!()]/.test(value)) throw new Error('Select a name or model supported by the agent filter grammar.')
    terms.push(prefix + value)
  }
  if (showDead) terms.push('(dead | !dead)')
  const query = new URLSearchParams({ limit: '500', order: 'id' })
  if (terms.length) query.set('filter', terms.join(' & '))
  if (filter.project) query.set('project', filter.project)
  for (const key of ['activeSince', 'activeUntil'] as const) {
    if (!filter[key]) continue
    const date = new Date(filter[key])
    if (!Number.isFinite(date.getTime())) throw new Error('Choose a valid activity date.')
    query.set(key, date.toISOString())
  }
  if (filter.activeWithinMs) query.set('activeSince', new Date(now - filter.activeWithinMs).toISOString())
  if (filter.activeSince && filter.activeUntil && Date.parse(filter.activeSince) > Date.parse(filter.activeUntil)) {
    throw new Error('Activity start must precede activity end.')
  }
  if (filter.talkedToMe) {
    if (!userId) throw new Error('Your identity is needed to find agents you have talked to.')
    query.set('talkedWith', userId)
  }
  return query
}

/**
 * The footer's awake count (Skip, chat#10982610): "x/y awake" while a filter
 * is applied, x the awake agents matching it and y all awake agents, and plain
 * "y awake" with none. While more filtered rows remain to load, x counts only
 * the loaded ones and reads "x+".
 */
export function awakeCountLabel(totalAwake: number, matchingAwake: number | null, moreToLoad = false): string {
  if (matchingAwake === null) return `${totalAwake} awake`
  return `${matchingAwake}${moreToLoad ? '+' : ''}/${totalAwake} awake`
}
