#!/usr/bin/env node
// MCP entry for a Claude cloud session on the tailnet: join the fleet as an
// ordinary agent under this session's own identity, then serve the ordinary
// tlda MCP server. Nothing here holds a secret; the tailnet is the boundary, as
// it is for local agents. Registered by setup.sh. See docs/claude-cloud-workers.md.
//
// stdout belongs to the MCP protocol once the server starts, so this file
// writes nothing to it.
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalCloudSession, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
// Claude Code gives a stdio server 30 seconds to start and does not retry it;
// the SessionStart hook may still be bringing the tailnet up.
const CONNECT_WAIT_MS = 20000

export function cloudJoinSettings(environment = process.env) {
  const session = environment.CLAUDE_CODE_REMOTE_SESSION_ID
  const server = environment.TLDA_FLEET_SERVER
  const machine = environment.TLDA_CLOUD_MACHINE
  const envName = environment.TLDA_CLOUD_ENV || 'cloud'
  const missing = [
    environment.CLAUDE_CODE_REMOTE === 'true' ? null : 'CLAUDE_CODE_REMOTE=true (this is not a Claude cloud session)',
    isCloudSessionId(session) ? null : `CLAUDE_CODE_REMOTE_SESSION_ID (got ${JSON.stringify(session ?? null)})`,
    typeof server === 'string' && /^https?:\/\/[^/]+$/.test(server) ? null : `TLDA_FLEET_SERVER as an origin (got ${JSON.stringify(server ?? null)})`,
    typeof machine === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(machine) ? null : `TLDA_CLOUD_MACHINE, the account's cloud machine name in server.yaml cloudMachines (got ${JSON.stringify(machine ?? null)})`,
    /^[a-z0-9][a-z0-9-]{0,62}$/.test(envName) ? null : `TLDA_CLOUD_ENV (got ${JSON.stringify(envName)})`,
  ].filter(Boolean)
  if (missing.length) throw new Error(`cannot join the fleet: missing or invalid ${missing.join('; ')}`)
  const sessionId = canonicalCloudSession(session)
  return { sessionId, server, machine, envName, name: `claude-${sessionId.slice(-8).toLowerCase()}` }
}

// A configuration directory that names only the one server this session joins.
export function writeCloudConfig(dir, { server, envName }) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'daemon.yaml'), JSON.stringify({ environments: { default: envName, values: { [envName]: { database: server, store: server, licenseKey: '', runtimeRoot: repo } } } }, null, 2) + '\n')
}

async function waitForServer(server, { waitMs = CONNECT_WAIT_MS, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  const started = now()
  let last = null
  while (now() - started < waitMs) {
    try {
      const response = await fetch(`${server}/api/health`, { signal: AbortSignal.timeout(5000) })
      if (response.ok) return
      last = `HTTP ${response.status}`
    } catch (error) { last = error.cause?.code || error.cause?.message || error.message }
    await sleep(1000)
  }
  throw new Error(`could not reach ${server}/api/health within ${waitMs / 1000}s (last: ${last}); the tailnet SessionStart hook reports its own status`)
}

export async function joinFleet(settings, { register } = {}) {
  const { wsCloudIdentity, wsMintShell } = register || await import('../../agent-launch/register.mjs')
  const { fleetId, joined } = await wsCloudIdentity(settings.sessionId)
  // A session's first join mints its row (with the default subscriptions);
  // every later join only logs in, so its subscriptions stay as it left them.
  if (!joined) await wsMintShell({ fleetId, name: settings.name, kind: 'claude', machineId: settings.machine, envName: settings.envName, metadata: { cloud_session_id: settings.sessionId } })
  return { fleetId, joined }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Without an account cloud machine this session keeps its configured hosted
  // binding, unchanged, until it is given one.
  if (!process.env.TLDA_CLOUD_MACHINE) await (await import('../hosted-mcp-bridge.mjs')).runBridge()
  else try {
    const settings = cloudJoinSettings()
    const configDir = join(homedir(), '.config', 'tlda-cloud')
    writeCloudConfig(configDir, settings)
    // Read at module load by everything below, so set before any import.
    Object.assign(process.env, { FLEET_HARNESS: 'claude', TLDA_CONFIG_DIR: configDir, TLDA_ENV: settings.envName, TLDA_MACHINE_ID: settings.machine, FLEET_DAEMON_KEY: `${settings.machine}:${settings.envName}` })
    await waitForServer(settings.server)
    const { fleetId, joined } = await joinFleet(settings)
    process.env.FLEET_ID = fleetId
    console.error(`tlda cloud join: ${joined ? 'rejoined' : 'joined'} as ${fleetId} (session ${settings.sessionId}, route ${process.env.FLEET_DAEMON_KEY})`)
    await import('../../mcp-server/index.mjs')
  } catch (error) {
    console.error(`tlda cloud join: ${error.message}`)
    process.exit(1)
  }
}
