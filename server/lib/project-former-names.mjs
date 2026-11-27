// A renamed project keeps its earlier names in `project.json` `formerNames`.
// They are reserved: no project is created under one, and every former name
// resolves to the project that holds it now, in one hop. A rename of B to C
// carries B's own former names into C's list, so A, renamed to B and then to
// C, is in C's list and resolves to C directly. There is no alias table and
// no editing of the list apart from a rename.

// The project `name` names now: itself, the project holding it as a former
// name, or null. Two projects holding the same former name is a broken store,
// and is refused rather than resolved to either.
export function resolveFromProjects(projects, name) {
  if (projects.some(project => project?.name === name)) return { current: name, former: false }
  const holders = projects.filter(project => Array.isArray(project?.formerNames) && project.formerNames.includes(name))
  if (holders.length > 1) {
    throw new Error(`"${name}" is a former name of ${holders.length} projects (${holders.map(project => project.name).sort().join(', ')}); it resolves to none of them`)
  }
  return holders.length ? { current: holders[0].name, former: true } : null
}

// The former names a project has after a rename from `from`: from's own former
// names and `from` itself, without the new name (a rename back to an earlier
// name takes that name out of the list).
export function formerNamesAfterRename(project, to) {
  const names = [...(Array.isArray(project.formerNames) ? project.formerNames : []), project.name]
  return [...new Set(names)].filter(name => name !== to)
}
