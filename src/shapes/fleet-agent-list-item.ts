// Tasks come from a fresh filter on every render; their entries are the store's
// task objects, so the same entries mean the same tasks.
type ListItemProps = {
  agent: unknown
  spawnModels: unknown
  tasks: readonly unknown[]
  contextPct: number | undefined
  expanded: boolean
  childCount: number
  childrenFolded: boolean
  knownProjects: readonly string[]
  clock: number
  onCycle: unknown
  startDrag: unknown
}

export function sameListItemProps(a: ListItemProps, b: ListItemProps) {
  return a.agent === b.agent && a.spawnModels === b.spawnModels && a.contextPct === b.contextPct
    && a.expanded === b.expanded && a.childCount === b.childCount && a.childrenFolded === b.childrenFolded
    && a.knownProjects === b.knownProjects && a.clock === b.clock && a.onCycle === b.onCycle && a.startDrag === b.startDrag
    && a.tasks.length === b.tasks.length && a.tasks.every((task, i) => task === b.tasks[i])
}
