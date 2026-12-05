#!/usr/bin/env node
// MCP entry for a Claude cloud session on the tailnet: join the fleet as an
// ordinary agent under this session's own identity, then serve the ordinary
// tlda MCP server. Nothing here holds a secret; the tailnet is the boundary, as
// it is for local agents. Registered by setup.sh. See docs/claude-cloud-workers.md.
//
// stdout belongs to the MCP protocol once the server starts, so this file
// writes nothing to it.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalCloudSession, isCloudSessionId } from '../../shared/cloud-session-identity.mjs'
import { resolveFleetServer } from './find-server.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
// Claude Code gives a stdio server 30 seconds to start and does not retry it;
// the SessionStart hook may still be bringing the tailnet up.
const CONNECT_WAIT_MS = 20000
// How long after the process starts a recorded start waits for the server to
// confirm its identity before serving anyway. Counted from process start, not
// from the confirm, because the 30s limit runs from spawn: on a cold container
// resume node took 6.3s to reach this file's first write, and the MCP server's
// import then needed more than 5.9s, against about 0.5s warm. A budget of 18s
// counted from the confirm left 0.1s on that resume and the handshake missed the
// limit. 16s from start leaves 14s for the import and handshake, about twice
// the cold import seen. A confirm against a reachable server measured about
// 0.65s, so this runs out only while the tailnet is still coming up.
export const CONFIRM_BUDGET_MS = 16000
// How long a confirmation still in flight after the budget keeps waiting.
const CONFIRM_WAIT_MS = 180000
// After a confirmation the server did not answer, while serving unconfirmed.
export const CONFIRM_RETRY_MS = 10000
const IDENTITY_FILE = 'identity.json'
// The cloudMachines name the setup guide writes into server.yaml, so an
// environment holding only TS_AUTHKEY joins under it.
export const DEFAULT_CLOUD_MACHINE = 'claude-cloud'

export function cloudJoinSettings(environment = process.env) {
  const session = environment.CLAUDE_CODE_REMOTE_SESSION_ID
  // Unset, the server is found on the tailnet at start (find-server.mjs).
  const server = environment.TLDA_FLEET_SERVER || null
  const machine = environment.TLDA_CLOUD_MACHINE || DEFAULT_CLOUD_MACHINE
  const envName = environment.TLDA_CLOUD_ENV || 'cloud'
  const missing = [
    environment.CLAUDE_CODE_REMOTE === 'true' ? null : 'CLAUDE_CODE_REMOTE=true (this is not a Claude cloud session)',
    isCloudSessionId(session) ? null : `CLAUDE_CODE_REMOTE_SESSION_ID (got ${JSON.stringify(session ?? null)})`,
    server === null || /^https?:\/\/[^/]+$/.test(server) ? null : `TLDA_FLEET_SERVER as an origin (got ${JSON.stringify(server)})`,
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

// The fleet id the server gave this session at its last completed join. The id
// cannot be derived locally: a row migrated from a hosted binding keeps its own
// id, which the session id does not determine (server/lib/cloud-join.mjs).
export function readJoinedIdentity(dir, { sessionId, machine }) {
  let recorded
  try { recorded = JSON.parse(readFileSync(join(dir, IDENTITY_FILE), 'utf8')) } catch { return null }
  return recorded?.sessionId === sessionId && recorded?.machine === machine && /^fleet:[\w-]+$/.test(recorded?.fleetId || '') ? recorded.fleetId : null
}

export function recordJoinedIdentity(dir, { sessionId, machine }, fleetId) {
  writeFileSync(join(dir, IDENTITY_FILE), JSON.stringify({ sessionId, machine, fleetId }) + '\n')
}

export function forgetJoinedIdentity(dir) {
  rmSync(join(dir, IDENTITY_FILE), { force: true })
}

// Asks the server who this session is, expecting `recorded`. A definite answer
// that is anything else (another id, not joined, or a refusal such as a
// retired row) rejects with `definite`, naming what the server said; only a
// server that never answered rejects without it.
export async function confirmJoinedIdentity(settings, recorded, { register, wait = waitForServer } = {}) {
  await wait(settings.server, { waitMs: CONFIRM_WAIT_MS })
  const { wsCloudIdentity } = register || await import('../../agent-launch/register.mjs')
  let answer
  try {
    answer = await wsCloudIdentity(settings.sessionId, settings.machine)
  } catch (error) {
    if (!error.serverRefused) throw error
    throw Object.assign(new Error(`recorded as ${recorded}, but the server refuses session ${settings.sessionId} under ${settings.machine}: ${error.message}`), { definite: true })
  }
  const { fleetId, joined } = answer
  if (fleetId !== recorded || !joined) {
    throw Object.assign(new Error(`recorded as ${recorded}, but the server answers ${fleetId}${joined ? '' : ' (not yet joined)'} for session ${settings.sessionId} under ${settings.machine}`), { definite: true })
  }
  return fleetId
}

// The server's origin: TLDA_FLEET_SERVER, or the tailnet's tlda server, asked
// again each second while the SessionStart hook may still be bringing the
// tailnet up. Fails with the last attempt's account of what it saw.
export async function findServer({ waitMs = CONNECT_WAIT_MS, resolve = resolveFleetServer, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  const started = now()
  for (;;) {
    try { return (await resolve()).server } catch (error) {
      if (now() - started >= waitMs) throw new Error(`${error.message} (asked for ${waitMs / 1000}s)`)
    }
    await sleep(1000)
  }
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
  const { fleetId, joined } = await wsCloudIdentity(settings.sessionId, settings.machine)
  // A session's first join reserves its row under its machine, with the default
  // subscriptions; every later join only logs in, so its subscriptions stay as
  // it left them.
  if (!joined) await wsMintShell({ fleetId, name: settings.name, kind: 'claude', machineId: settings.machine, envName: settings.envName,
    metadata: { cloud_session_id: settings.sessionId, cloud_machine: settings.machine } })
  return { fleetId, joined }
}

// One status line for the SessionStart hook: whether this session can join,
// checked before the tlda MCP server tries. When the MCP server fails to start
// Claude Code shows only "Connection closed", and its stderr reaches nobody, so
// the reasons it would fail are stated here: settings join.mjs refuses, a
// server it cannot find, or a cloud machine name the server does not accept.
// Asks the server who this session is (cloud-identity), which changes nothing.
export async function checkJoin({ env = process.env, resolve = resolveFleetServer, register } = {}) {
  let settings
  try { settings = cloudJoinSettings(env) } catch (error) { return `tlda join: ${error.message}` }
  let server = settings.server
  if (!server) {
    try { server = (await resolve({ env })).server } catch (error) { return `tlda join: cannot join: ${error.message}` }
  }
  const { wsCloudIdentity } = register || await import('../../agent-launch/register.mjs')
  try {
    const { fleetId, joined } = await wsCloudIdentity(settings.sessionId, settings.machine, { api: server })
    return `tlda join: ${server} accepts cloud machine ${settings.machine}; this session ${joined ? 'joined as' : 'will join as'} ${fleetId}`
  } catch (error) {
    return `tlda join: cannot join ${server} as cloud machine ${settings.machine}: ${error.message}`
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--check') {
    console.log(await checkJoin())
    process.exit(0)
  }
  try {
    const settings = cloudJoinSettings()
    settings.server ??= await findServer()
    const configDir = join(homedir(), '.config', 'tlda-cloud')
    writeCloudConfig(configDir, settings)
    // Read at module load by everything below, so set before any import.
    Object.assign(process.env, { FLEET_HARNESS: 'claude', TLDA_CONFIG_DIR: configDir, TLDA_ENV: settings.envName, TLDA_MACHINE_ID: settings.machine, FLEET_DAEMON_KEY: `${settings.machine}:${settings.envName}` })
    const recorded = readJoinedIdentity(configDir, settings)
    if (recorded) {
      // A session that has joined before confirms the id the server last gave
      // it before serving, within a budget that keeps the MCP handshake inside
      // Claude Code's 30s limit. The import reads FLEET_ID at load and its
      // channel logs in at once, so nothing acts as that id before the server
      // agrees to it, unless the budget runs out first.
      const refused = error => {
        forgetJoinedIdentity(configDir)
        console.error(`tlda cloud join: ${error.message}; stopping, and the next start joins from the server`)
        process.exit(1)
      }
      const confirm = confirmJoinedIdentity(settings, recorded)
      const outcome = await Promise.race([
        confirm.then(fleetId => ({ fleetId }), error => ({ error })),
        new Promise(done => setTimeout(() => done({ late: true }), Math.max(0, CONFIRM_BUDGET_MS - process.uptime() * 1000)).unref()),
      ])
      if (outcome.error?.definite) refused(outcome.error)
      process.env.FLEET_ID = recorded
      // Serving unconfirmed, by either route, keeps confirming until the server
      // answers: a confirmation exits on a definite answer as above, and one the
      // server did not answer is tried again.
      const keepConfirming = pending => pending.then(
        fleetId => console.error(`tlda cloud join: server confirms ${fleetId}`),
        error => {
          if (error.definite) return refused(error)
          console.error(`tlda cloud join: the server did not answer (${error.message}); serving as ${recorded} unconfirmed, confirming again in ${CONFIRM_RETRY_MS / 1000}s`)
          setTimeout(() => keepConfirming(confirmJoinedIdentity(settings, recorded)), CONFIRM_RETRY_MS)
        })
      if (outcome.fleetId) {
        console.error(`tlda cloud join: server confirms ${recorded}; serving (session ${settings.sessionId}, route ${process.env.FLEET_DAEMON_KEY})`)
      } else if (outcome.error) {
        keepConfirming(Promise.reject(outcome.error))
      } else {
        console.error(`tlda cloud join: no answer from the server within ${CONFIRM_BUDGET_MS / 1000}s of starting; serving as ${recorded}, recorded at the last join, while confirming`)
        keepConfirming(confirm)
      }
      await import('../../mcp-server/index.mjs')
    } else {
      await waitForServer(settings.server)
      const { fleetId, joined } = await joinFleet(settings)
      process.env.FLEET_ID = fleetId
      recordJoinedIdentity(configDir, settings, fleetId)
      console.error(`tlda cloud join: ${joined ? 'rejoined' : 'joined'} as ${fleetId} (session ${settings.sessionId}, route ${process.env.FLEET_DAEMON_KEY})`)
      await import('../../mcp-server/index.mjs')
    }
  } catch (error) {
    console.error(`tlda cloud join: ${error.message}`)
    process.exit(1)
  }
}
