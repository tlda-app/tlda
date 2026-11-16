/** A sortable column of the agents table: the header that sorts by it names it. */
export type AgentPanelSort = 'active' | 'name' | 'model' | 'ctx' | 'task' | 'project'
/** Which agents the table lists: everyone live, or only the awake. */
export type AgentPanelScope = 'all' | 'awake'
export type AgentModelOrder = 'name' | 'catalog'
export type AgentPanelView = { sort: AgentPanelSort; asc: boolean; scope: AgentPanelScope; modelOrder?: AgentModelOrder }

const SORTS: readonly AgentPanelSort[] = ['active', 'name', 'model', 'ctx', 'task', 'project']

/** The direction a column sorts in on its first click: names read A→Z, quantities biggest first. */
export function firstClickAscending(sort: AgentPanelSort): boolean {
  return sort === 'name' || sort === 'model' || sort === 'project'
}

/**
 * The stored view, read as the current shape. Views stored before the table
 * sorted by its own headers named sorts the table no longer has (`priority`,
 * `contact`, `status`) and a `foldProjects` flag; they read as the default
 * Active sort, newest first, over all agents.
 */
export function normalizeAgentsView(value: unknown): AgentPanelView {
  const stored = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const sort = SORTS.includes(stored.sort as AgentPanelSort) ? stored.sort as AgentPanelSort : 'active'
  return {
    sort,
    asc: sort === stored.sort && typeof stored.asc === 'boolean' ? stored.asc : firstClickAscending(sort),
    scope: stored.scope === 'awake' ? 'awake' : 'all',
    ...(stored.modelOrder === 'catalog' ? { modelOrder: 'catalog' as const } : {}),
  }
}

/** Model has two named comparators; other headers reverse their current direction. */
export function clickColumn(view: AgentPanelView, sort: AgentPanelSort): AgentPanelView {
  if (sort === 'model') {
    if (view.sort !== 'model' || (!view.asc && view.modelOrder === 'catalog')) {
      const { modelOrder: _modelOrder, ...rest } = view
      return { ...rest, sort, asc: true }
    }
    if (view.asc) return { ...view, asc: false }
    return { ...view, asc: true, modelOrder: 'catalog' }
  }
  return view.sort === sort ? { ...view, asc: !view.asc } : { ...view, sort, asc: firstClickAscending(sort) }
}

/** The visible description uses the measured field, not a generic up/down label. */
export function agentPanelSortDescription(view: Pick<AgentPanelView, 'sort' | 'asc' | 'modelOrder'>): string {
  switch (view.sort) {
    case 'name': return `Agent · ${view.asc ? 'A–Z' : 'Z–A'}`
    case 'model': return view.modelOrder === 'catalog'
      ? `Model · catalog ${view.asc ? 'first–last' : 'last–first'} (group, then level; unknown last)`
      : `Model · ${view.asc ? 'A–Z' : 'Z–A'}`
    case 'project': return `Label · ${view.asc ? 'A–Z' : 'Z–A'}`
    case 'ctx': return `Context · ${view.asc ? 'lowest' : 'highest'} first`
    case 'task': return `Task · ${view.asc ? 'hibernating' : 'awake'} first, then title`
    default: return `Active · ${view.asc ? 'oldest' : 'newest'} first`
  }
}

type ActivityOrderAgent = { id: string; _band: string; _ts: number; _bandEnteredAt: number }

/** Keep equal displayed activity buckets stable until an agent enters a new one. */
export function agentPanelActivityOrder(a: ActivityOrderAgent, b: ActivityOrderAgent, direction = -1): number {
  if (a._band !== b._band) return direction * (a._ts - b._ts)
  return direction * (a._bandEnteredAt - b._bandEnteredAt) || direction * (a._ts - b._ts)
}

/** What each column shows for an agent, as its sort reads it. Empty means the cell is blank. */
export type AgentPanelSortKeys = {
  name: (agent: any) => string
  model: (agent: any) => string
  /** Configured catalog group and level, not an inferred price or capability tier. */
  modelCatalog?: (agent: any) => { group: string; level: number } | null
  ctx: (agent: any) => number | null | undefined
  /** 0 an awake agent's task, 1 a hibernating agent's task, null no task. */
  task: (agent: any) => { rank: number; text: string } | null
  project: (agent: any) => string
}

const emptyLast = (aEmpty: boolean, bEmpty: boolean) => (aEmpty === bEmpty ? 0 : aEmpty ? 1 : -1)

/**
 * Order two agents by the sorted column. A blank cell sorts last in either
 * direction, so reversing a column never puts a screen of blanks first. Ties
 * fall to the name, then the id, so the order is total.
 */
export function agentPanelColumnOrder(a: any, b: any, view: Pick<AgentPanelView, 'sort' | 'asc' | 'modelOrder'>, keys: AgentPanelSortKeys): number {
  const dir = view.asc ? 1 : -1
  const byName = () => keys.name(a).localeCompare(keys.name(b)) || String(a.id).localeCompare(String(b.id))
  const text = (get: (agent: any) => string) => {
    const x = get(a)
    const y = get(b)
    return emptyLast(!x, !y) || dir * x.localeCompare(y) || byName()
  }
  switch (view.sort) {
    case 'name': return dir * keys.name(a).localeCompare(keys.name(b)) || String(a.id).localeCompare(String(b.id))
    case 'model': {
      if (view.modelOrder !== 'catalog') return text(keys.model)
      const x = keys.modelCatalog?.(a)
      const y = keys.modelCatalog?.(b)
      return emptyLast(!x, !y)
        || (x && y ? dir * (x.group.localeCompare(y.group) || x.level - y.level) : 0)
        || text(keys.model)
    }
    case 'project': return text(keys.project)
    case 'ctx': {
      const x = keys.ctx(a)
      const y = keys.ctx(b)
      return emptyLast(x == null, y == null) || (x != null && y != null ? dir * (x - y) : 0) || byName()
    }
    case 'task': {
      const x = keys.task(a)
      const y = keys.task(b)
      if (!x || !y) return emptyLast(!x, !y) || byName()
      // First click (descending) puts the most active task first: rank 0.
      return -dir * (x.rank - y.rank) || x.text.localeCompare(y.text) || byName()
    }
    default: return agentPanelActivityOrder(a, b, dir) || String(a.id).localeCompare(String(b.id))
  }
}

export { fleetAgentProject } from '../../shared/fleet-agent-project.mjs'

export function shouldPageMoreAgentRows(rowItems: readonly unknown[], lastPagedRowCount: number): boolean {
  return rowItems.length > 0 && rowItems.length !== lastPagedRowCount
}
