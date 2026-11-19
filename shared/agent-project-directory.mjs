// Preserve the recipient policy: the bound directory must contain the project
// as a whole path segment, including when the agent works in a nested directory.
export function agentWorksOnProject(cwd, project) {
  if (!cwd || !project) return false
  const parts = String(cwd).split('/').filter(Boolean)
  return parts.includes(project)
}
