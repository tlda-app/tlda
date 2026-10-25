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
 * @param {object|null} exact the row whose mint id or fleet id is exactly `name`, or null
 * @param {object[]} sameName every row whose friendly name is `name`
 * @returns {{ target: object } | { error: string }}
 */
export function restartMcpTarget(name, exact, sameName = []) {
  const describe = rows => rows.map(row => `${row.mintId}${row.fleetId ? ` (${row.fleetId})` : ' (never joined)'}`).join(', ')
  // An exact mint or fleet id names one row and is used as given; it still has
  // to have joined, since the daemon restarts by fleet id.
  if (exact) {
    if (exact.fleetId) return { target: exact }
    return { error: `local agent ${exact.mintId} never joined, so there is no fleet id to restart` }
  }
  // A friendly name is checked for ambiguity before anything is chosen.
  const joined = sameName.filter(row => row?.fleetId)
  if (joined.length === 1) return { target: joined[0] }
  if (joined.length > 1) {
    const environments = [...new Set(joined.map(row => row.envName || '(unset)'))]
    return { error: `${joined.length} joined local agents are named "${name}"${environments.length > 1 ? ` across environments ${environments.join(', ')}` : ''}: ${describe(joined)}; restart one by its mint id or fleet id` }
  }
  if (sameName.length) {
    return { error: `no local agent named "${name}" has joined, so there is no fleet id to restart: ${describe(sameName)}` }
  }
  return { error: `no local agent found for "${name}"` }
}

/** The retry loop's bound: past this many rounds a restart that has not finished is reported as failed. */
export const RESTART_MCP_MAX_ATTEMPTS = 8
