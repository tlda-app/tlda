/** Display relationships only: paths and source ownership stay on the daemon. */
export function nearestEnclosingProjects(bindings) {
  const directories = bindings.filter(binding => typeof binding.sourceDir === 'string')
    .map(binding => ({ project: binding.project, directory: binding.sourceDir.replace(/\/+$/, '') || '/' }))
  return new Map(directories.map(child => {
    const enclosing = directories.filter(parent => parent.project !== child.project
      && parent.directory !== child.directory
      && child.directory.startsWith(parent.directory === '/' ? '/' : `${parent.directory}/`))
    const nearestLength = Math.max(-1, ...enclosing.map(parent => parent.directory.length))
    return [child.project, enclosing.filter(parent => parent.directory.length === nearestLength).map(parent => parent.project)]
  }))
}

/** Keep sibling order, preserve IDs, and retain the ancestor context of search hits. */
export function projectPickerRows(projects, parents, matches = () => true) {
  const names = new Set(projects)
  const children = new Map()
  for (const project of projects) {
    const parent = names.has(parents[project]) && parents[project] !== project ? parents[project] : null
    const siblings = children.get(parent) || []
    siblings.push(project)
    children.set(parent, siblings)
  }
  const visited = new Set()
  const visit = (project, depth) => {
    if (visited.has(project)) return []
    visited.add(project)
    const descendants = (children.get(project) || []).flatMap(child => visit(child, depth + 1))
    return matches(project) || descendants.length ? [{ project, depth }, ...descendants] : []
  }
  const rows = (children.get(null) || []).flatMap(project => visit(project, 0))
  // Conflicting reports must never make a selectable project disappear.
  for (const project of projects) if (!visited.has(project)) rows.push(...visit(project, 0))
  return rows
}
