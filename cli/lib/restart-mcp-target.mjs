// Which local mint row `tlda-dev restart-mcp <name>` restarts.
//
// A friendly name can have several rows: a mint that never joined (a failed or
// abandoned launch) keeps the name and is newer than the running agent's own
// row. The daemon's restart needs the agent's fleet id, and an unjoined row has
// none, so restarting it was refused with "agent id required" on every attempt.
// The agent that answers to the name is the row that joined, the one with a
// fleet id.

import { retiredRefusalMessage } from '../../daemon/retired-refusal.mjs'

// A retired identity stays dead: Skip's rule is that agents he has killed do
// not come back, and the daemon's wake refuses them for the same reason. A
// restart is a hibernate and a wake, so it refuses them too.
const retiredRefusal = row => retiredRefusalMessage(row, row.mintId)

/**
 * @param {string} name the identifier given on the command line
 * @param {object|null} exact the row whose mint id or fleet id is exactly `name`, or null
 * @param {object[]} sameName every row whose friendly name is `name`
 * @param {{ envName?: string }} opts the environment this daemon serves; rows of other environments are never chosen
 * @returns {{ target: object } | { error: string }}
 */
export function restartMcpTarget(name, exact, sameName = [], { envName = null } = {}) {
  const describe = rows => rows.map(row => `${row.mintId}${row.fleetId ? ` (${row.fleetId})` : ' (never joined)'}`).join(', ')
  const inEnv = row => !envName || !row?.envName || row.envName === envName
  // An exact mint or fleet id names one row and is used as given, within this
  // environment; it still has to have joined, since the daemon restarts by fleet id.
  if (exact) {
    if (!inEnv(exact)) return { error: `local agent ${exact.mintId} belongs to environment ${exact.envName}, not ${envName}` }
    if (exact.processState?.retired) return { error: retiredRefusal(exact) }
    if (exact.fleetId) return { target: exact }
    return { error: `local agent ${exact.mintId} never joined, so there is no fleet id to restart` }
  }
  // A friendly name is checked for ambiguity before anything is chosen, and only
  // among this environment's rows.
  const here = sameName.filter(inEnv)
  const joined = here.filter(row => row?.fleetId)
  const living = joined.filter(row => !row.processState?.retired)
  if (living.length === 1) return { target: living[0] }
  if (living.length > 1) {
    return { error: `${living.length} joined local agents are named "${name}" in ${envName || 'this environment'}: ${describe(living)}; restart one by its mint id or fleet id` }
  }
  if (joined.length) return { error: retiredRefusal(joined[0]) }
  if (here.length) {
    return { error: `no local agent named "${name}" has joined, so there is no fleet id to restart: ${describe(here)}` }
  }
  return { error: `no local agent found for "${name}"${envName ? ` in ${envName}` : ''}` }
}

/**
 * The retry loop's bounds: past this many rounds a restart that has not
 * finished is reported as failed, and each round's daemon call is abandoned
 * after RESTART_MCP_CALL_TIMEOUT_MS, since a wake waits for the agent to log in.
 */
export const RESTART_MCP_MAX_ATTEMPTS = 8
export const RESTART_MCP_CALL_TIMEOUT_MS = 5 * 60_000

/**
 * What the retry loop does with a failed round. Only a failure before the
 * request reached the daemon is retried: after the send, the daemon's kill and
 * wake may be under way whatever the socket saw, so another send could overlap
 * them. A definite answer from the daemon is final too.
 * @returns {'retry'|'unknown'|'final'}
 */
export function restartMcpErrorDisposition(error) {
  if (error?.permanent) return 'final'
  if (error?.requestSent && !error?.daemonAnswered) return 'unknown'
  if (error?.requestSent || error?.daemonAnswered) return 'final'
  return 'retry'
}
