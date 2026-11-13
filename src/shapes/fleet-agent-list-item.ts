// Tasks come from a fresh filter on every render; their entries are the store's
// task objects, so the same entries mean the same tasks. `capability` is the
// row's daemon-capabilities entry: a daemon going down changes it without
// replacing the agent object, and the row's health is read through it.
type ListItemProps = {
  agent: unknown
  capability: unknown
  spawnModels: unknown
  tasks: readonly unknown[]
  contextPct: number | undefined
  expanded: boolean
  isChild?: boolean
  childCount: number
  childrenFolded: boolean
  knownProjects: readonly string[]
  clock: number
  onCycle: unknown
  startDrag: unknown
}

export function sameListItemProps(a: ListItemProps, b: ListItemProps) {
  return a.agent === b.agent && a.capability === b.capability && a.spawnModels === b.spawnModels && a.contextPct === b.contextPct
    && a.expanded === b.expanded && a.isChild === b.isChild && a.childCount === b.childCount && a.childrenFolded === b.childrenFolded
    && a.knownProjects === b.knownProjects && a.clock === b.clock && a.onCycle === b.onCycle && a.startDrag === b.startDrag
    && a.tasks.length === b.tasks.length && a.tasks.every((task, i) => task === b.tasks[i])
}

// An agent's copy carrying its sort keys, reused while its row object and time
// bucket are the same. A fresh copy on every recompute gave every row a new
// `agent` on every agents update anywhere in the fleet, so every row rendered.
export function sortableAgent<T extends object>(cache: WeakMap<object, any>, agent: T, ts: number, band: string, enteredAt: number) {
  const kept = cache.get(agent)
  if (kept && kept._band === band && kept._bandEnteredAt === enteredAt) return kept as T & { _ts: number; _band: string; _bandEnteredAt: number }
  const sortable = { ...agent, _ts: ts, _band: band, _bandEnteredAt: enteredAt }
  cache.set(agent, sortable)
  return sortable
}
