// Line- and text-anchored marks are placed through the source lookup that a
// LaTeX build writes (lookup.json, from synctex). A document rendered any other
// way, such as a Quarto HTML deck or chapter, has none: its lookup.json is empty.
export const NO_SOURCE_LOOKUP_MESSAGE =
  "this document has no source lookup (it is not LaTeX-rendered, e.g. a Quarto HTML deck or chapter), " +
  "so line- and text-anchored highlights and arrows aren't available; use a card or a page-anchored mark"

// The renderers known to write no source lookup. Anything else, including a
// project with no recorded renderer, is treated as LaTeX and its lookup is read.
const RENDERERS_WITHOUT_SOURCE_LOOKUP = new Set(['markdown', 'quarto', 'identity'])

/** Whether a project's build writes a source lookup. A project with no recorded renderer predates the field and is LaTeX. */
export function projectHasSourceLookup(project) {
  return !RENDERERS_WITHOUT_SOURCE_LOOKUP.has(project?.renderer)
}

/**
 * Why a line- or text-anchored mark cannot be placed in `name`, or null when
 * its source lookup is usable. The format answer comes only from the project's
 * renderer; a LaTeX project whose lookup is missing, empty or unreadable is
 * reported as what was observed, never as "not LaTeX-rendered".
 *
 * fetchProject(name) and fetchLookup(name) each resolve to
 * { status, body } (body: parsed JSON, or undefined when there was none) or
 * reject with the transport error.
 */
export async function sourceLookupProblem(name, { fetchProject, fetchLookup }) {
  let project
  try {
    project = await fetchProject(name)
  } catch (error) {
    return `could not read project "${name}" to place the mark: ${error?.message || error}`
  }
  if (project.status !== 200 || !project.body) {
    return `could not read project "${name}" to place the mark: HTTP ${project.status}`
  }
  if (!projectHasSourceLookup(project.body)) return NO_SOURCE_LOOKUP_MESSAGE

  let lookup
  try {
    lookup = await fetchLookup(name)
  } catch (error) {
    return `could not read the source lookup of "${name}": ${error?.message || error}`
  }
  const build = project.body.lastBuild
    ? `last build ${project.body.buildStatus || 'of unknown status'} at ${project.body.lastBuild}`
    : 'it has no recorded build'
  if (lookup.status === 204 || lookup.status === 404 || (lookup.status === 200 && lookup.body === undefined)) {
    return `"${name}" is LaTeX-rendered but has no source lookup yet (HTTP ${lookup.status}; ${build})`
  }
  if (lookup.status !== 200) return `could not read the source lookup of "${name}": HTTP ${lookup.status}`
  const lines = lookup.body?.lines
  if (!lines || typeof lines !== 'object') return `the source lookup of "${name}" is not a lookup: it has no lines (${build})`
  if (Object.keys(lines).length === 0) return `"${name}" is LaTeX-rendered but its source lookup is empty (${build})`
  return null
}
