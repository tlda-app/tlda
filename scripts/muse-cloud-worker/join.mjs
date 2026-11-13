#!/usr/bin/env node
// Join a Muse Code cloud worker session to the tlda fleet as an ordinary agent,
// then start the ordinary tlda MCP server on stdio.
//
// Registered by setup.sh in $XDG_CONFIG_HOME/muse/settings.json under
// mcpServers.tlda. When Muse starts the MCP server it invokes this script.
//
// Required environment variables (from settings.json or the worker container):
//   TLDA_FLEET_SERVER       https://<your-tlda-host>.<tailnet>.ts.net
//   TLDA_CLOUD_MACHINE      <machine-name in server.yaml cloudMachines>
//
// Session identity (first non-empty wins):
//   1. MUSE_CLOUD_SESSION_ID (explicit cloud session ID from container/launcher)
//   2. MUSE_SESSION_ID       (explicit session ID env override)
//   3. MUSE_SESSION_ID_FILE  (path to a file written by container entrypoint)
//   4. Most recent local Muse session file in $XDG_STATE_HOME/muse/sessions
//      (or ~/.local/state/muse/sessions) matching the current workspace.
//
// Optional environment variables:
//   TLDA_CLOUD_ENV          defaults to "cloud"
//   TLDA_REPO_ROOT          path to the tlda checkout inside the container
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isMuseCloudSessionId } from '../../shared/cloud-session-identity.mjs'

const INSTALLED_REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
export const CONFIRM_BUDGET_MS = 12000
export const CONFIRM_RETRY_MS = 10000

const sleep = ms => new Promise(done => setTimeout(done, ms))
const fail = msg => {
  process.stderr.write(`tlda muse-cloud join: ${msg}\n`)
  process.exit(1)
}

export const isMuseSessionId = isMuseCloudSessionId

// Discover the active Muse session ID from the local state directory when no
// explicit session ID environment variable was injected into the MCP child.
export function discoverLocalSessionId(stateDir, workspace = null) {
  const sessionsDir = join(stateDir, 'sessions')
  if (!existsSync(sessionsDir)) return null
  let entries
  try {
    entries = readdirSync(sessionsDir).filter(name => name.endsWith('.json'))
  } catch {
    // unreadable sessions directory
    return null
  }
  const resolvedWorkspace = workspace ? resolve(workspace) : null
  const candidates = []
  for (const name of entries) {
    const fullPath = join(sessionsDir, name)
    let stat
    try {
      stat = statSync(fullPath)
    } catch {
      // transient file removal
      continue
    }
    let parsed = null
    try {
      parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
    } catch {
      // ignore malformed session json
    }
    const idFromFile = (typeof parsed?.session_id === 'string' && parsed.session_id.trim())
      || (typeof parsed?.id === 'string' && parsed.id.trim())
      || name.slice(0, -'.json'.length)
    if (!isMuseSessionId(idFromFile)) continue
    if (resolvedWorkspace && typeof parsed?.workspace === 'string') {
      if (resolve(parsed.workspace) !== resolvedWorkspace) continue
    }
    candidates.push({ id: idFromFile, mtimeMs: stat.mtimeMs })
  }
  if (!candidates.length) return null
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return candidates[0].id
}

export function resolveSessionId(env = process.env, { cwd = process.cwd() } = {}) {
  for (const key of ['MUSE_CLOUD_SESSION_ID', 'MUSE_SESSION_ID']) {
    const val = env[key]?.trim()
    if (val) {
      if (!isMuseSessionId(val)) throw new Error(`${key} is not a valid session id (got ${JSON.stringify(val)})`)
      return { sessionId: val, source: key }
    }
  }
  if (env.MUSE_SESSION_ID_FILE?.trim()) {
    const filePath = env.MUSE_SESSION_ID_FILE.trim()
    if (!existsSync(filePath)) throw new Error(`MUSE_SESSION_ID_FILE does not exist: ${filePath}`)
    const val = readFileSync(filePath, 'utf8').trim()
    if (!isMuseSessionId(val)) throw new Error(`MUSE_SESSION_ID_FILE (${filePath}) did not contain a valid session id`)
    return { sessionId: val, source: 'MUSE_SESSION_ID_FILE' }
  }
  const home = env.HOME || homedir()
  const stateHome = env.XDG_STATE_HOME || join(home, '.local/state')
  const discovered = discoverLocalSessionId(join(stateHome, 'muse'), env.MUSE_WORKSPACE || cwd)
    || discoverLocalSessionId(join(stateHome, 'muse'), null)
  if (discovered) return { sessionId: discovered, source: 'state-dir' }
  throw new Error(
    'No Muse session ID found. Set MUSE_CLOUD_SESSION_ID (or MUSE_SESSION_ID / MUSE_SESSION_ID_FILE) ' +
    'in the worker environment, or ensure $XDG_STATE_HOME/muse/sessions contains an active session.'
  )
}

export function validateSettings(env = process.env, options = {}) {
  const { sessionId, source: sessionSource } = resolveSessionId(env, options)
  const server = env.TLDA_FLEET_SERVER?.trim().replace(/\/+$/, '')
  const machine = env.TLDA_CLOUD_MACHINE?.trim()
  const envName = (env.TLDA_CLOUD_ENV || 'cloud').trim()
  if (!server || !/^https?:\/\/[^\s/]+$/.test(server)) {
    throw new Error('TLDA_FLEET_SERVER must be set to the fleet server origin (e.g. https://tlda.example.ts.net)')
  }
  if (!machine || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(machine)) {
    throw new Error('TLDA_CLOUD_MACHINE must be set to this account\'s machine name in server.yaml cloudMachines (lowercase letters, digits, -)')
  }
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(envName)) {
    throw new Error(`TLDA_CLOUD_ENV must be a lowercase environment name (got ${JSON.stringify(envName)})`)
  }
  return { sessionId, sessionSource, server, machine, envName }
}

export function resolveRepoRoot(env = process.env, { allowInstalled = true } = {}) {
  const isCheckout = dir =>
    Boolean(dir && existsSync(join(dir, 'mcp-server/index.mjs')) && existsSync(join(dir, 'agent-launch/register.mjs')))
  if (env.TLDA_REPO_ROOT?.trim()) {
    const custom = resolve(env.TLDA_REPO_ROOT.trim())
    if (!isCheckout(custom)) {
      throw new Error(`TLDA_REPO_ROOT (${custom}) does not contain mcp-server/index.mjs and agent-launch/register.mjs`)
    }
    return custom
  }
  if (allowInstalled && isCheckout(INSTALLED_REPO_ROOT)) return INSTALLED_REPO_ROOT
  const home = env.HOME || homedir()
  const candidates = [
    join(home, 'work/tlda'),
    join(home, 'tlda'),
    '/workspace/tlda',
    '/opt/tlda',
  ]
  for (const candidate of candidates) {
    if (isCheckout(candidate)) return candidate
  }
  throw new Error('Cannot locate tlda checkout. Set TLDA_REPO_ROOT=/path/to/tlda or clone the repo at ~/work/tlda')
}

async function waitForServer(server, { timeoutMs = 20000, fetchImpl = fetch } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'unreachable'
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(`${server}/api/health`, { signal: AbortSignal.timeout(2500) })
      if (response.ok) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error?.cause?.code || error?.code || error?.message || String(error)
    }
    await sleep(500)
  }
  throw new Error(`could not reach ${server}/api/health (${lastError}). Is the tailnet up in this container?`)
}

export function readJoinedIdentity(configDir, { sessionId, machine }) {
  try {
    const saved = JSON.parse(readFileSync(join(configDir, 'identity.json'), 'utf8'))
    const match = saved?.sessionId === sessionId && saved?.machine === machine && /^fleet:[\w-]+$/.test(saved?.fleetId || '')
    return match ? saved.fleetId : null
  } catch {
    // absent or unreadable identity cache
    return null
  }
}

export function recordJoinedIdentity(configDir, { sessionId, machine }, fleetId) {
  writeFileSync(join(configDir, 'identity.json'), JSON.stringify({
    sessionId,
    machine,
    provider: 'muse',
    fleetId,
    joinedAt: new Date().toISOString(),
  }, null, 2) + '\n', { mode: 0o600 })
}

export function forgetJoinedIdentity(configDir) {
  try {
    unlinkSync(join(configDir, 'identity.json'))
  } catch {
    // already absent
  }
}

const definiteMismatch = message => Object.assign(new Error(message), { definite: true })

export async function confirmJoinedIdentity(settings, recorded, {
  timeoutMs = CONFIRM_BUDGET_MS,
  wait = waitForServer,
  register = null,
  repoRoot = null,
} = {}) {
  const reg = register || await import(pathToFileURL(join(repoRoot || resolveRepoRoot(), 'agent-launch/register.mjs')).href)
  const started = Date.now()
  await wait(settings.server, { timeoutMs })
  const remaining = Math.max(1500, timeoutMs - (Date.now() - started))
  let current
  try {
    current = await reg.wsCloudIdentity(settings.sessionId, settings.machine, { api: settings.server, timeoutMs: remaining })
  } catch (error) {
    if (error?.serverRefused) {
      throw definiteMismatch(`recorded as ${recorded}, but the server refuses session ${settings.sessionId} under ${settings.machine}: ${error.message}`)
    }
    throw error
  }
  if (current.fleetId !== recorded || !current.joined) {
    throw definiteMismatch(
      `recorded as ${recorded}, but the server answers ${current.fleetId}${current.joined ? '' : ' (not yet joined)'} for session ${settings.sessionId} under ${settings.machine}`
    )
  }
  return recorded
}

export function buildDaemonConfigYaml({ envName, server, repoRoot }) {
  return [
    'environments:',
    `  default: ${JSON.stringify(envName)}`,
    '  values:',
    `    ${JSON.stringify(envName)}:`,
    `      database: ${JSON.stringify(server)}`,
    `      store: ${JSON.stringify(server)}`,
    '      licenseKey: ""',
    `      runtimeRoot: ${JSON.stringify(repoRoot)}`,
    'terminalInputAllowed: false',
    '',
  ].join('\n')
}

export async function joinAndLaunch({
  env = process.env,
  wait = waitForServer,
  register = null,
  startMcp = null,
  stderr = process.stderr,
} = {}) {
  const settings = validateSettings(env)
  const repoRoot = resolveRepoRoot(env)
  const home = env.HOME || homedir()
  const configDir = env.TLDA_CONFIG_DIR || join(home, '.config', 'tlda-muse-cloud')
  mkdirSync(configDir, { recursive: true, mode: 0o700 })

  writeFileSync(
    join(configDir, 'daemon.yaml'),
    buildDaemonConfigYaml({ envName: settings.envName, server: settings.server, repoRoot }),
    { mode: 0o600 }
  )
  env.TLDA_CONFIG_DIR = configDir
  env.TLDA_ENV = settings.envName

  const reg = register || await import(pathToFileURL(join(repoRoot, 'agent-launch/register.mjs')).href)
  const recorded = readJoinedIdentity(configDir, settings)
  let fleetId = recorded
  let confirmInBackground = false

  if (recorded) {
    const budget = Math.max(2500, CONFIRM_BUDGET_MS - Math.round(process.uptime() * 1000))
    try {
      await confirmJoinedIdentity(settings, recorded, { timeoutMs: budget, wait, register: reg, repoRoot })
      stderr.write(`tlda muse-cloud join: server confirms ${recorded}; serving\n`)
    } catch (error) {
      if (error.definite) {
        forgetJoinedIdentity(configDir)
        throw new Error(`${error.message}; stopping, and the next start joins from the server`)
      }
      stderr.write(
        `tlda muse-cloud join: no answer from the server within ${CONFIRM_BUDGET_MS / 1000}s of starting; ` +
        `serving as ${recorded}, recorded at the last join, while confirming\n`
      )
      confirmInBackground = true
    }
  } else {
    await wait(settings.server)
    const { fleetId: id, joined } = await reg.wsCloudIdentity(settings.sessionId, settings.machine, { api: settings.server })
    fleetId = id
    if (!joined) {
      const reserved = await reg.wsMintShell({
        agent_id: fleetId,
        kind: 'muse',
        machine_id: settings.machine,
        env_name: settings.envName,
        metadata: {
          kind: 'muse',
          cloud_session_id: settings.sessionId,
          cloud_machine: settings.machine,
          session_source: settings.sessionSource,
        },
        api: settings.server,
      })
      if (!reserved?.ok) {
        throw new Error(`could not reserve ${fleetId}: ${reserved?.error || JSON.stringify(reserved)}`)
      }
    }
    recordJoinedIdentity(configDir, settings, fleetId)
    stderr.write(`tlda muse-cloud join: session ${settings.sessionId} joined as ${fleetId} on ${settings.machine}:${settings.envName}\n`)
  }

  Object.assign(env, {
    FLEET_ID: fleetId,
    FLEET_MINT_ID: fleetId,
    FLEET_HARNESS: 'muse',
    FLEET_DAEMON_KEY: `${settings.machine}:${settings.envName}`,
    TLDA_MACHINE_ID: settings.machine,
    MUSE_CLOUD_SESSION_ID: settings.sessionId,
  })

  if (startMcp) {
    await startMcp({ fleetId, configDir, settings, repoRoot })
  } else {
    await import(pathToFileURL(join(repoRoot, 'mcp-server/index.mjs')).href)
  }

  if (confirmInBackground) {
    ;(async () => {
      for (;;) {
        try {
          await confirmJoinedIdentity(settings, recorded, { timeoutMs: 10000, wait, register: reg, repoRoot })
          stderr.write(`tlda muse-cloud join: server confirms ${recorded}\n`)
          return
        } catch (error) {
          if (error.definite) {
            forgetJoinedIdentity(configDir)
            stderr.write(`tlda muse-cloud join: ${error.message}; stopping, and the next start joins from the server\n`)
            process.exit(1)
          }
          stderr.write(
            `tlda muse-cloud join: the server did not answer (${error.message}); ` +
            `serving as ${recorded} unconfirmed, confirming again in ${CONFIRM_RETRY_MS / 1000}s\n`
          )
          await sleep(CONFIRM_RETRY_MS)
        }
      }
    })()
  }

  return { fleetId, configDir, settings, repoRoot }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  joinAndLaunch().catch(error => fail(error?.message || String(error)))
}
