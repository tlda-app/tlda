// Which local mint row `tlda-dev restart-mcp <name>` restarts.
//
// A friendly name can have several rows: a mint that never joined (a failed or
// abandoned launch) keeps the name and is newer than the running agent's own
// row. The daemon's restart needs the agent's fleet id, and an unjoined row has
// none, so restarting it was refused with "agent id required" on every attempt.
// The agent that answers to the name is the row that joined, the one with a
// fleet id.

/**
 * @param {string} name the identifier given on the command line
 * @param {object|null} resolved what MintStore.resolve(name) returned
 * @param {object[]} sameName every row with this friendly name
 * @returns {{ target: object } | { error: string }}
 */
export function restartMcpTarget(name, resolved, sameName = []) {
  if (resolved?.fleetId) return { target: resolved }
  const joined = sameName.filter(row => row?.fleetId)
  const describe = rows => rows.map(row => `${row.mintId}${row.fleetId ? ` (${row.fleetId})` : ' (never joined)'}`).join(', ')
  if (joined.length === 1) return { target: joined[0] }
  if (joined.length > 1) {
    const environments = [...new Set(joined.map(row => row.envName || '(unset)'))]
    return { error: `${joined.length} joined local agents are named "${name}"${environments.length > 1 ? ` across environments ${environments.join(', ')}` : ''}: ${describe(joined)}; restart one by its mint id or fleet id` }
  }
  if (sameName.length || resolved) {
    return { error: `no local agent named "${name}" has joined, so there is no fleet id to restart: ${describe(sameName.length ? sameName : [resolved])}` }
  }
  return { error: `no local agent found for "${name}"` }
}

/** The retry loop's bound: past this many rounds a restart that has not finished is reported as failed. */
export const RESTART_MCP_MAX_ATTEMPTS = 8
