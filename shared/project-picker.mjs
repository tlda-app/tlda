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

/**
 * Picker rows carrying the book's own structure.
 *
 * The directory rule above answers "what encloses this checkout", which is not
 * the question someone picking a chapter is asking. A book's items are its
 * items in the order the book declares them, so the primary book's linked
 * members become its children in manifest order, and the book itself leads the
 * list. Everything outside the book keeps the directory relationship.
 *
 * Only the PRIMARY collection restructures anything. A server carries many
 * manifests — the live book, stale item copies, test copies — and with none
 * named primary there is nothing to say which is the live book, so nothing is
 * reordered and the directory rule stands.
 */
export function bookPickerRows(projects, parents, collections, matches = () => true) {
  const primary = (collections || []).find(collection => collection?.primary)
  if (!primary) return projectPickerRows(projects, parents, matches)
  const names = new Set(projects)
  const members = [...new Set(primary.members
    .filter(member => member.state === 'linked' && names.has(member.name) && member.name !== primary.owner)
    .map(member => member.name))]
  const memberSet = new Set(members)
  const bookParents = { ...parents }
  if (names.has(primary.owner)) {
    for (const member of members) bookParents[member] = primary.owner
    // The book leads the list rather than nesting under whatever directory
    // encloses its checkout.
    bookParents[primary.owner] = null
  }
  const ordered = [
    ...(names.has(primary.owner) ? [primary.owner] : []),
    ...members,
    ...projects.filter(project => project !== primary.owner && !memberSet.has(project)),
  ]
  return projectPickerRows(ordered, bookParents, matches)
}

/** The picker's hierarchy as a child-to-parent map, for following it (fleetProjectDescendants). */
export function bookPickerParents(projects, parents, collections) {
  const ancestors = []
  return Object.fromEntries(bookPickerRows(projects, parents, collections).map(row => {
    ancestors[row.depth] = row.project
    return [row.project, row.depth ? ancestors[row.depth - 1] : null]
  }))
}

/** Put a preferred project first without separating its children from it. */
export function currentProjectFirst(rows, currentProject) {
  const index = rows.findIndex(row => row.project === currentProject)
  if (index <= 0) return rows
  const depth = rows[index].depth
  let end = index + 1
  while (end < rows.length && rows[end].depth > depth) end++
  const branch = rows.slice(index, end).map(row => ({ ...row, depth: row.depth - depth }))
  return [...branch, ...rows.slice(0, index), ...rows.slice(end)]
}

export function duplicateProjectTitles(projects) {
  const namesByTitle = new Map()
  for (const project of projects) {
    const title = project.title || project.name
    const names = namesByTitle.get(title) || new Set()
    names.add(project.name)
    namesByTitle.set(title, names)
  }
  return new Set([...namesByTitle].filter(([, names]) => names.size > 1).map(([title]) => title))
}
