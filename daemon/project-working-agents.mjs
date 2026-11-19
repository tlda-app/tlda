import { agentWorksOnProject } from '../shared/agent-project-directory.mjs'

// The server supplies runtime-eligible candidates. Only this daemon's bound
// directory decides their project match; no directory or grant leaves the owner.
export function createProjectWorkingAgents({ permissionLedger, daemonKey, log = console }) {
  if (!daemonKey || typeof permissionLedger?.getProcessBindingSummary !== 'function') {
    throw new Error('project working-agent lookup requires an owning daemon and binding reader')
  }
  return function projectWorkingAgents({ project, agent_ids: agentIds } = {}) {
    if (typeof project !== 'string' || !project || project.includes('/')
      || !Array.isArray(agentIds) || agentIds.some(id => typeof id !== 'string' || !id)) {
      throw new Error('project working-agent lookup requires a project and agent IDs')
    }
    return {
      outcomes: [...new Set(agentIds)].map(agentId => {
        const unresolved = reason => ({ agentId, outcome: 'unresolved', reason })
        let row
        try {
          row = permissionLedger.getProcessBindingSummary(agentId, daemonKey)
        } catch (error) {
          log.warn(`[working-agents] binding read failed for ${agentId} on ${daemonKey}: ${error.message}`)
          return unresolved('binding-read-failed')
        }
        if (!row || row.id !== agentId || row.daemonKey !== daemonKey || !row.tmuxSession) {
          return unresolved('binding-unavailable')
        }
        if (typeof row.cwd !== 'string' || !row.cwd.trim()) return unresolved('directory-unavailable')
        return { agentId, outcome: agentWorksOnProject(row.cwd, project) ? 'match' : 'nonmatch' }
      }),
    }
  }
}
