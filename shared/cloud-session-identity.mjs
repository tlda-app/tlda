import { createHash } from 'node:crypto'

// A Claude cloud session joins the fleet under an identity derived from its own
// session id, so every join of one session — a restart, a second MCP process, a
// resume on a replaced VM — lands on the same agent row without a lookup.
export const isCloudSessionId = value => typeof value === 'string' && /^(?:session|cse)_[A-Za-z0-9]{1,200}$/.test(value)
export const canonicalCloudSession = id => id.replace(/^cse_/, 'session_')

export function cloudSessionFleetId(session) {
  if (!isCloudSessionId(session)) throw new Error(`Not a cloud session id: ${JSON.stringify(session ?? null)}`)
  return `fleet:${createHash('sha256').update(`tlda-cloud-session:${canonicalCloudSession(session)}`).digest('hex').slice(0, 8)}`
}

// Deployment-owned: which daemon machine names are cloud accounts, and the
// Claude configuration directory (logged in as that account) the server uses to
// queue turns into their sessions. `{ <machine>: { provider, accountContext } }`.
export function validateCloudMachinesConfig(config, label = 'server.yaml') {
  if (config === undefined) return null
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${label}: cloudMachines must be a map of machine name to { provider, accountContext }`)
  for (const [machine, entry] of Object.entries(config)) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(machine)) throw new Error(`${label}: cloudMachines key ${JSON.stringify(machine)} must be a daemon machine name (lowercase letters, digits, -)`)
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['provider', 'accountContext', 'launch', 'appSurfaceDaemon'].includes(key))) throw new Error(`${label}: cloudMachines.${machine} supports only provider, accountContext, launch and appSurfaceDaemon`)
    if (entry.provider !== 'claude') throw new Error(`${label}: cloudMachines.${machine}.provider must be "claude"; no other provider can queue a turn into an existing session`)
    if (typeof entry.accountContext !== 'string' || !entry.accountContext.startsWith('/')) throw new Error(`${label}: cloudMachines.${machine}.accountContext must be the absolute path of a Claude Code config directory logged in as that account`)
    // Optional: the daemon (`machine:env`) whose app-lane guidance surface this
    // machine's sessions install at start (GET /mcp/hosted/app-surface).
    if (entry.appSurfaceDaemon !== undefined && (typeof entry.appSurfaceDaemon !== 'string' || !/^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/.test(entry.appSurfaceDaemon))) {
      throw new Error(`${label}: cloudMachines.${machine}.appSurfaceDaemon must be a daemon key, machine:env (e.g. mini:testing); got ${JSON.stringify(entry.appSurfaceDaemon)}`)
    }
    // Optional: the routine a launch fires to start a new session, and the
    // server environment variable holding its per-routine fire token.
    if (entry.launch !== undefined) {
      const launch = entry.launch
      if (!launch || typeof launch !== 'object' || Array.isArray(launch) || Object.keys(launch).some(key => !['routineId', 'tokenEnv'].includes(key))) throw new Error(`${label}: cloudMachines.${machine}.launch supports only routineId and tokenEnv`)
      if (typeof launch.routineId !== 'string' || !/^trig_[A-Za-z0-9]+$/.test(launch.routineId)) throw new Error(`${label}: cloudMachines.${machine}.launch.routineId must be the routine's trig_… id`)
      if (typeof launch.tokenEnv !== 'string' || !/^TLDA_LAUNCH_TOKEN(?:_[A-Z0-9]+)*$/.test(launch.tokenEnv)) throw new Error(`${label}: cloudMachines.${machine}.launch.tokenEnv must be TLDA_LAUNCH_TOKEN or TLDA_LAUNCH_TOKEN_<NAME>, the server environment variable holding the routine's fire token`)
    }
  }
  return config
}
