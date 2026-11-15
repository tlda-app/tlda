/**
 * The project identity displayed by the agent directory's folder chip.
 * @param {any} agent
 * @param {readonly string[]} knownProjects
 */
export function fleetAgentProject(agent, knownProjects = []) {
  const meta = agent?.metadata || {}
  const labels = agent?.labels || []
  const cwd = String(meta.cwd || agent?.cwd || labels.find(label => label.startsWith('cwd:'))?.slice(4) || '').split('/').filter(Boolean).at(-1) || ''
  return String(meta.project || meta.doc || agent?.project ||
    labels.find(label => label.startsWith('project:'))?.slice(8) ||
    labels.find(label => knownProjects.includes(label)) ||
    (knownProjects.includes(cwd) ? cwd : '')).trim()
}

/** Follow the picker's relationships, not spelling prefixes or agent lineage. */
export function fleetProjectDescendants(project, parents = {}) {
  const selected = new Set([project])
  let changed = true
  while (changed) {
    changed = false
    for (const [child, parent] of Object.entries(parents)) {
      if (!selected.has(child) && selected.has(parent)) { selected.add(child); changed = true }
    }
  }
  return selected
}
