import fs from 'fs'
import { execFile } from 'child_process'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { activeEnvName, gitAuthorEnv } from '../identity.mjs'
import { resolveAgyModel, resolveAgyModelSelection } from '../models.mjs'
import { kickoffPrompt as codexKickoffPrompt } from './codex.mjs'
import { dnsAliasPreloadPath } from './dns-alias-preload.mjs'
import { exactTmuxWindowTarget } from '../../shared/tmux-target.mjs'
import { soleOwnedRuntime } from '../process-tree.mjs'
import { assertManagedMcpEntry, managedMcpCommand } from '../../shared/managed-mcp.mjs'
import { agentModeHookCommand, laneHookBridgeCommand, nativeSpawnHookCommand, resolveLaneArtifacts } from './lane-hooks.mjs'
import {
  inspectAgyConversationOwner,
  probeAgyOpenConversations,
  readAgyLastConversationsPointer,
} from '../../agent-runtime/agy-session-identity.mjs'

const execFileP = promisify(execFile)

// The agy CLI keeps its auth token profile under the operator's HOME
// (~/.gemini). An isolated HOME signs the session out (measured: the TUI
// shows "You are currently not signed in" and offers Google OAuth), so the
// harness always launches with the real HOME (XDG/HOME isolation, the muse
// pattern, does not apply here). Per-agent identity rides the process
// environment instead: the MCP server child inherits agy's FLEET_*,
// measured on a live spawn.
const AGY_RUNTIME = /(?:^|\s|[/\\])agy(?:\.exe)?(?:\s|$)/

export const capabilities = Object.freeze({
  headlessJson: true,
  nativeResume: true,
  nativeCancellation: false,
  fleetReady: true,
  fleetBlocker: null,
})

function sq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function sqEnv(entry) {
  const [key, ...rest] = String(entry).split('=')
  return `${key}=${sq(rest.join('='))}`
}

function appendLaunchFlags(parts, harnessOptions = {}) {
  for (const flag of [...(harnessOptions.required || []), ...(harnessOptions.preferences || [])]) {
    if (typeof flag !== 'string' || !flag.trim()) continue
    if (!parts.includes(flag)) parts.push(flag)
  }
}

function passthroughConfigEnv(env = {}) {
  return ['TLDA_CONFIG_DIR', 'TLDA_AGENT_CONFIG_DIR', 'CLAUDE_CONFIG_DIR']
    .filter(key => env[key])
    .map(key => [key, String(env[key])])
}

export function resolveModel(model, options = {}) {
  return resolveAgyModel(model, options)
}

export function resolveModelSelection(model, options = {}) {
  return resolveAgyModelSelection(model, options)
}

export function resumeId(handle) {
  return handle?.sessionId || null
}

// Shared fleet kickoff contract. The text lives in one place (codex) so the
// contract cannot drift between adapters.
export function kickoffPrompt(name) {
  // Agy loads both workspace and global rules before the first model turn,
  // for Gemini and Opus alike. Asking for a file read repeats that guidance.
  return codexKickoffPrompt(name, { readProjectGuidance: false })
}

// The standby rendezvous. agy's MCP tools arrive ~15s after startup while
// the --prompt-interactive turn fires at ~5s, so a bare kickoff burns its
// first turn on recon (measured: `which tlda || find / ...`, then stuck on
// a permission prompt). The prefix below sequences instead of contradicting:
// turn 1 ends as a fast harmless STANDBY42 reply, and the harness wakes the
// agent with a short follow-up once the tools are up. Framed as "do nothing"
// the model reads it as an injection against the kickoff and ignores it
// (measured); framed as step 1 of 2 it complies (measured).
export const AGY_STANDBY_MARKER = 'STANDBY42'
const AGY_STANDBY_PREFIX = 'Your tlda MCP tools arrive about 30 seconds after startup. Step 1, do it now: reply with exactly STANDBY42 and nothing else. Your actual task arrives as my next message; do not act on it until then. --- '
export function agyAgentKickoffTag(tag) {
  const clean = String(tag || '').trim()
  return clean ? `[tlda-agent:${clean}]` : ''
}
function resolveAgyConfigDir(agentConfigDir) {
  if (!agentConfigDir) return null
  const clean = String(agentConfigDir)
  const agySubdir = path.join(clean, 'agy')
  return fs.statSync(agySubdir, { throwIfNoEntry: false })?.isDirectory() ? agySubdir : clean
}

export function standbyKickoffPrompt(name, { agentTag = null } = {}) {
  const marker = agyAgentKickoffTag(agentTag)
  return `${AGY_STANDBY_PREFIX}${marker ? `${marker} ` : ''}${kickoffPrompt(name)}`
}
// Short follow-up the rendezvous injects once the tools are up. Short on
// purpose: agy's composer digests ~20 chars/sec and Enter never submits a
// long single line (both measured), so the wake must stay small.
export const AGY_WAKE_LOGIN_TEXT = 'Your tlda tools are loaded. Call login() now, then follow your kickoff.'

function fleetEnvEntries({ fleetId, localAgentId, tmuxSession, name, config, env }) {
  const entries = []
  if (fleetId) entries.push(`FLEET_ID=${sq(fleetId)}`)
  if (localAgentId) entries.push(`FLEET_LOCAL_ID=${sq(localAgentId)}`)
  if (localAgentId) entries.push(`FLEET_MINT_ID=${sq(localAgentId)}`)
  entries.push(`FLEET_TMUX_SESSION=${sq(tmuxSession)}`)
  entries.push('FLEET_HARNESS=agy')
  if (name) entries.push(`FLEET_NAME=${sq(name)}`)
  if (env.TLDA_MACHINE_ID) entries.push(`TLDA_MACHINE_ID=${sq(env.TLDA_MACHINE_ID)}`)
  const configName = activeEnvName(config, env)
  if (configName) entries.push(`TLDA_ENV=${sq(configName)}`)
  if (env.TLDA_MACHINE_ID && configName) entries.push(`FLEET_DAEMON_KEY=${sq(`${env.TLDA_MACHINE_ID}:${configName}`)}`)
  for (const [key, value] of passthroughConfigEnv(env)) entries.push(`${key}=${sq(value)}`)
  return { entries, configName }
}

// Workspace trust and non-interactive defaults pre-seed, the codex
// ensureProjectTrusted precedent: agy asks "Do you trust the contents of
// this project?" on first launch per cwd, and the answer persists in
// ~/.gemini/antigravity-cli/settings.json under `trustedWorkspaces`
// (measured: exact paths, no parent-dir inheritance); after a turn it can
// also replace the composer with its proactive feedback survey ("How's the
// CLI experience so far? Help us improve:") unless `showFeedbackSurvey` is
// `false` in the same file. Pre-writing both keeps the dialogs out of the
// mint path. Merge, never overwrite: preserve operators' own settings.
export function ensureAgyProjectTrusted(cwd, home = os.homedir()) {
  if (!cwd) return false
  const project = fs.realpathSync(cwd)
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json')
  let parsed = {}
  try {
    const text = fs.readFileSync(file, 'utf8')
    parsed = text.trim() ? JSON.parse(text) : {}
  } catch (e) {
    if (e.code === 'ENOENT') parsed = {}
    else throw new Error(`agy refuses to overwrite unreadable settings at ${file}: ${e.message}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`agy refuses to overwrite non-object settings at ${file}`)
  }
  const trusted = parsed.trustedWorkspaces
  if (trusted !== undefined && !Array.isArray(trusted)) {
    throw new Error(`agy refuses to overwrite non-array trustedWorkspaces at ${file}`)
  }
  const list = trusted ? [...trusted] : []
  const needsTrust = !list.includes(project)
  const needsSurveyDisable = parsed.showFeedbackSurvey !== false
  if (!needsTrust && !needsSurveyDisable) return false
  if (needsTrust) list.push(project)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify({ ...parsed, showFeedbackSurvey: false, trustedWorkspaces: list }, null, 2)}\n`)
  fs.renameSync(tmp, file)
  return true
}

// Bare `agy` fails lookup inside the fenced shell (measured: the first
// lookup misses while an immediate retry hits, so mints die before agy ever
// runs). Resolve here, in the unsandboxed spawner, and embed the absolute
// path so the child never searches. A missing binary throws now, with the
// searched PATH in the message, instead of dying as a bare session.
function resolveAgyBinary({ pathValue }) {
  for (const dir of String(pathValue || '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, 'agy')
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // Not executable here; keep searching.
    }
  }
  throw new Error(`agy binary not found on PATH (${pathValue || '(empty)'})`)
}

// Antigravity's workspace customization loader skips symlinks inside `--add-dir`
// bundles (`.agents/skills -> ...`, `.agents/skills/<name> -> ...`, and even a
// symlinked `SKILL.md` inside a real directory all fail discovery). Materialize
// real directories and regular files, and unlink any pre-existing symlink
// directly before writing so repeat launches and older symlink bundles never
// traverse or mutate the shared lane config tree.
function removeBundleEntry(targetPath) {
  const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false })
  if (!stat) return
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fs.unlinkSync(targetPath)
    return
  }
  fs.rmSync(targetPath, { recursive: true, force: true })
}

function materializeBundleFile(targetPath, sourcePath) {
  removeBundleEntry(targetPath)
  if (!sourcePath) return
  const stat = fs.statSync(sourcePath)
  fs.copyFileSync(sourcePath, targetPath)
  fs.chmodSync(targetPath, stat.mode & 0o777)
}

function materializeAgyGuidance(targetPath, sourcePath, home) {
  removeBundleEntry(targetPath)
  if (!sourcePath) return
  let guidance = fs.readFileSync(sourcePath, 'utf8')
  // The generated lane contract extends the base contract already loaded by
  // Agy's global rule discovery. Carry only its additional text in the bundle;
  // leave a different or missing global contract and all source files intact.
  for (const relative of ['AGENTS.md', 'GEMINI.md', 'config/AGENTS.md', 'config/GEMINI.md']) {
    const globalPath = path.join(home, '.gemini', relative)
    if (!fs.statSync(globalPath, { throwIfNoEntry: false })?.isFile()) continue
    const globalGuidance = fs.readFileSync(globalPath, 'utf8')
    if (globalGuidance && guidance.startsWith(globalGuidance)) {
      guidance = guidance.slice(globalGuidance.length)
    }
  }
  if (guidance) fs.writeFileSync(targetPath, guidance, { mode: fs.statSync(sourcePath).mode & 0o777 })
}

function copyDereferencedTree(sourceDir, targetDir, visited = new Set()) {
  const realSource = fs.realpathSync(sourceDir)
  if (visited.has(realSource)) return
  const nextVisited = new Set(visited)
  nextVisited.add(realSource)
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 })
  for (const entry of fs.readdirSync(sourceDir)) {
    const srcItem = path.join(sourceDir, entry)
    const dstItem = path.join(targetDir, entry)
    const stat = fs.statSync(srcItem, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isDirectory()) {
      copyDereferencedTree(srcItem, dstItem, nextVisited)
    } else if (stat.isFile()) {
      fs.copyFileSync(srcItem, dstItem)
      fs.chmodSync(dstItem, stat.mode & 0o777)
    }
  }
}

function materializeBundleDirectory(targetPath, sourcePath) {
  removeBundleEntry(targetPath)
  if (!sourcePath) return
  copyDereferencedTree(sourcePath, targetPath)
}

function readExistingTrustedWorkspaces(home = os.homedir()) {
  const file = path.join(home, '.gemini', 'antigravity-cli', 'settings.json')
  try {
    if (!fs.existsSync(file)) return []
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(parsed?.trustedWorkspaces) ? parsed.trustedWorkspaces : []
  } catch {
    return []
  }
}

/**
 * Prepare a per-agent Agy customization workspace bundle under TMPDIR while
 * keeping HOME (`~/.gemini/antigravity-cli` OAuth login state) intact.
 *
 * Mounted via `--add-dir <bundleDir>` and session-trusted via `--settings`,
 * giving Agy agents:
 *   - `.agents/hooks.json`: `agent-mode-hook.mjs` + lane `PreToolUse` /
 *     `PostToolUse` / `PostInvocation` hooks via `lane-hook-bridge.mjs`
 *   - `.agents/skills`: dereferenced real copy of lane `skills/` (including
 *     companion resource files; Agy skips symlinked skill directories/files)
 *   - `AGENTS.md`: lane guidance beyond the contract Agy loads globally
 *   - `qualifications.json`: real copy of lane `qualifications.json`
 */
export function prepareAgyFleetBundle({
  fleetId = null,
  localAgentId = null,
  name = null,
  cwd = null,
  agentConfigDir = null,
  env = process.env,
  harnessOptions = {},
} = {}) {
  const sourceEnv = { ...env, ...(harnessOptions?.env || {}) }
  const home = sourceEnv.HOME || os.homedir()
  const identity = localAgentId || fleetId || name || 'agy'
  const tmpRoot = sourceEnv.TMPDIR || os.tmpdir()
  const bundleDir = path.join(tmpRoot, 'tlda-agy-launch', encodeURIComponent(String(identity)))
  const agentsDir = path.join(bundleDir, '.agents')
  fs.mkdirSync(path.join(bundleDir, '.git'), { recursive: true, mode: 0o700 })
  fs.mkdirSync(agentsDir, { recursive: true, mode: 0o700 })

  const effectiveConfigDir = resolveAgyConfigDir(agentConfigDir)
  const lane = resolveLaneArtifacts(effectiveConfigDir)
  materializeAgyGuidance(path.join(bundleDir, 'AGENTS.md'), lane.agentsMdPath, home)
  materializeBundleDirectory(path.join(agentsDir, 'skills'), lane.skillsDir)
  materializeBundleFile(path.join(bundleDir, 'qualifications.json'), lane.qualificationsPath)

  const hooksSpec = {
    'tlda-interaction-mode': {
      PreToolUse: [
        {
          matcher: '',
          hooks: [
            { type: 'command', command: agentModeHookCommand(), timeout: 5 },
          ],
        },
        { matcher: 'invoke_subagent', hooks: [{ type: 'command', command: nativeSpawnHookCommand(), timeout: 15 }] },
      ],
    },
    ...(effectiveConfigDir ? {
      'tlda-lane-hooks': {
        PreToolUse: [
          {
            matcher: '',
            hooks: [
              { type: 'command', command: laneHookBridgeCommand({ event: 'PreToolUse', harness: 'agy', agentConfigDir: effectiveConfigDir }), timeout: 15 },
            ],
          },
        ],
        PostToolUse: [
          {
            matcher: '',
            hooks: [
              { type: 'command', command: laneHookBridgeCommand({ event: 'PostToolUse', harness: 'agy', agentConfigDir: effectiveConfigDir }), timeout: 15 },
            ],
          },
        ],
        PostInvocation: [
          {
            type: 'command',
            command: laneHookBridgeCommand({ event: 'PostInvocation', harness: 'agy', agentConfigDir: effectiveConfigDir }),
            timeout: 5,
          },
        ],
      },
    } : {}),
  }
  fs.writeFileSync(path.join(agentsDir, 'hooks.json'), `${JSON.stringify(hooksSpec, null, 2)}\n`, { mode: 0o600 })

  const realBundleDir = fs.realpathSync(bundleDir)
  let realCwd = null
  if (cwd) {
    try { realCwd = fs.realpathSync(cwd) } catch { realCwd = cwd }
  }
  const trustedWorkspaces = [...new Set([
    ...readExistingTrustedWorkspaces(home),
    ...(realCwd ? [realCwd] : []),
    realBundleDir,
  ])]
  return {
    bundleDir,
    realBundleDir,
    lane,
    hooksSpec,
    sessionSettings: {
      showFeedbackSurvey: false,
      trustedWorkspaces,
    },
  }
}

export function buildCmd({
  fleetId,
  localAgentId,
  tmuxSession,
  model,
  name,
  cwd,
  effort,
  agentConfigDir: explicitAgentConfigDir = null,
  resumeId: resume = null,
  includePrompt = true,
  dnsAlias = null,
  env = process.env,
  config = {},
  harnessOptions = {},
} = {}) {
  const { entries } = fleetEnvEntries({ fleetId, localAgentId, tmuxSession, name, config, env })
  const rawAgentConfigDir = explicitAgentConfigDir || harnessOptions?.env?.TLDA_AGENT_CONFIG_DIR || env?.TLDA_AGENT_CONFIG_DIR || null
  const agentConfigDir = resolveAgyConfigDir(rawAgentConfigDir)
  const fleet = Boolean(fleetId || localAgentId || agentConfigDir)
  const bundle = fleet
    ? prepareAgyFleetBundle({ fleetId, localAgentId, name, cwd, agentConfigDir, env, harnessOptions })
    : null
  const effectiveEnvEntries = [...entries]
  if (agentConfigDir && !effectiveEnvEntries.some(e => e.startsWith('TLDA_AGENT_CONFIG_DIR=')) && !harnessOptions.env?.TLDA_AGENT_CONFIG_DIR) {
    effectiveEnvEntries.push(`TLDA_AGENT_CONFIG_DIR=${sq(agentConfigDir)}`)
  }
  if (bundle?.lane?.skillsDir && agentConfigDir && !fs.existsSync(path.join(agentConfigDir, 'skills'))) {
    const overridden = path.dirname(bundle.lane.skillsDir)
    const idx = effectiveEnvEntries.findIndex(e => e.startsWith('TLDA_AGENT_CONFIG_DIR='))
    if (idx >= 0) effectiveEnvEntries[idx] = `TLDA_AGENT_CONFIG_DIR=${sq(overridden)}`
  }
  const parts = [
    ...Object.entries(harnessOptions.env || {}).map(([key, value]) => `${key}=${sq(value)}`),
    ...effectiveEnvEntries,
  ]
  parts.push(...gitAuthorEnv(fleetId || localAgentId, name).map(v => sqEnv(v)))
  const dnsAliasPreload = dnsAlias ? dnsAliasPreloadPath() : null
  if (dnsAlias && dnsAliasPreload) {
    parts.push(`NODE_OPTIONS=${sq(`--require=${dnsAliasPreload}`)}`)
    parts.push(`TLDA_NODE_DNS_ALIAS_HOST=${sq(dnsAlias.host)}`)
    parts.push(`TLDA_NODE_DNS_ALIAS_ADDR=${sq(dnsAlias.address)}`)
  }
  const childPath = harnessOptions?.env?.PATH ?? env?.PATH ?? process.env.PATH ?? ''
  parts.push(sq(resolveAgyBinary({ pathValue: childPath })))
  const mcpFile = path.join(harnessOptions.env?.HOME || env.HOME || os.homedir(), '.gemini', 'config', 'mcp_config.json')
  const mcp = managedMcpCommand({ envName: activeEnvName(config, env) })
  let configured
  try { configured = JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers?.tlda }
  catch (error) { throw new Error(`Refusing agy MCP launch: cannot read ${mcpFile}: ${error.message}; expected ${mcp.args[0]}.`) }
  assertManagedMcpEntry(configured, mcp, mcpFile)
  if (model) parts.push(`--model ${sq(model)}`)
  if (effort) parts.push(`--effort ${sq(effort)}`)
  if (cwd) parts.push(`--add-dir ${sq(fs.realpathSync(cwd))}`)
  if (bundle) {
    parts.push(`--add-dir ${sq(bundle.realBundleDir)}`)
    parts.push(`--settings ${sq(JSON.stringify(bundle.sessionSettings))}`)
  }
  if (resume) parts.push(`--conversation ${sq(resume)}`)
  // The kickoff rides --prompt-interactive, never the composer: pasted text
  // digests at ~20 chars/sec and Enter submits no long single line (both
  // measured), so paste-and-submit cannot deliver it. The standby wrapper
  // keeps turn 1 harmless until the MCP tools arrive; the rendezvous wakes
  // the agent after. On resume the same turn replays into the old
  // conversation (measured: --conversation + --prompt-interactive combine),
  // which is what drives the resumed agent to log back in.
  const agentTag = fleetId || localAgentId || name || null
  if (includePrompt) parts.push('--prompt-interactive', sq(standbyKickoffPrompt(name, { agentTag })))
  appendLaunchFlags(parts, harnessOptions)
  return parts.join(' ')
}

function lastConversationsPath(home = os.homedir()) {
  return path.join(home, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json')
}

function summariesDbPath(home = os.homedir()) {
  return path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db')
}

// Live session identity for an agy TUI:
//   1. Primary: sole `agy` runtime under the tmux pane -> open `presence/<uuid>.lock`
//      or `conversations/<uuid>.db` descriptor held by that PID (or `--conversation`
//      in argv), refused if held by another live `agy` PID, already claimed in
//      `claimedSessionIds`, or whose kickoff/login transcript belongs to another seat.
//   2. Fallback: cwd-scoped `last_conversations.json[cwd]`, gated on owner
//      verification (refusing any conversation claimed by another PID/seat or
//      unverified when multiple agy runtimes are live) plus `conversation_summaries.db`
//      workspace URI and launch timestamp checks.
export async function resolveLiveSessionIdentity({
  agent,
  tmuxSession,
  tmuxArgs = [],
  tmuxSocket = null,
  now = Date.now,
  diagnose = false,
  processOwnedOnly = false,
  claimedSessionIds = null,
  _deps = {},
} = {}) {
  const unresolved = (failureStage) => diagnose ? { sessionId: null, conversationId: null, model: null, cwd: null, failureStage } : null
  const run = _deps.execFile || execFileP
  if (!tmuxSession) return unresolved('pane')
  const prefix = tmuxSocket ? ['-S', tmuxSocket] : tmuxArgs
  let paneOut
  try {
    ;({ stdout: paneOut } = await run('tmux', [...prefix, 'list-panes', '-t', exactTmuxWindowTarget(tmuxSession), '-F', '#{pane_pid}'], { timeout: 3000, encoding: 'utf8' }))
  } catch {
    return unresolved('pane')
  }
  const panePids = paneOut.trim().split('\n').filter(Boolean)
  if (!panePids.length) return unresolved('pane')
  let psOut
  try {
    ;({ stdout: psOut } = await run('ps', ['-eo', 'pid,ppid,args'], { timeout: 5000, encoding: 'utf8' }))
  } catch {
    return unresolved('pid')
  }
  const owned = soleOwnedRuntime(panePids, psOut, args => AGY_RUNTIME.test(args))
  if (!owned) return unresolved('pid')

  const rawCwd = agent?.cwd || null
  if (!rawCwd) return unresolved('cwd')
  let cwd = null
  try {
    cwd = fs.realpathSync(rawCwd)
  } catch {
    return unresolved('cwd')
  }

  const home = _deps.home || os.homedir()
  const probe = await probeAgyOpenConversations({
    ownedPid: owned.pid,
    ownedArgs: owned.args,
    psText: psOut,
    isAgyRuntime: args => AGY_RUNTIME.test(args),
    execFile: run,
    probeOpenFds: _deps.probeOpenFds,
  })

  const claimedByOthers = new Set(probe.otherLiveConversationIds)
  for (const source of [claimedSessionIds, agent?.claimedSessionIds]) {
    if (!source) continue
    for (const id of source) {
      if (typeof id === 'string' && id.trim()) claimedByOthers.add(id.trim())
    }
  }

  const launchTs = Date.parse(agent?.registered_at || '') || (now() - 60_000)
  const checkSummaryRow = async (conversationId, { allowMissingStore = false } = {}) => {
    const dbFile = _deps.summariesDbPath || summariesDbPath(home)
    if (allowMissingStore && !_deps.summariesDbPath && !fs.existsSync(dbFile)) {
      return { ok: true }
    }
    try {
      const { DatabaseSync } = _deps.sqlite || await import('node:sqlite')
      const db = new DatabaseSync(dbFile, { readOnly: true })
      try {
        const row = db.prepare(
          'SELECT conversation_id, workspace_uris, last_modified_time FROM conversation_summaries WHERE conversation_id = ?',
        ).get(conversationId)
        if (!row) return allowMissingStore ? { ok: true } : { ok: false, stage: 'workspace' }
        const uris = row.workspace_uris ? JSON.parse(row.workspace_uris) : []
        const scoped = Array.isArray(uris) && uris.some(uri => {
          try {
            const p = new URL(uri).pathname
            const decoded = decodeURIComponent(p)
            if (p === cwd || decoded === cwd || p === rawCwd || decoded === rawCwd) return true
            try { return fs.realpathSync(decoded) === cwd } catch { return false }
          } catch {
            return uri === cwd || uri === `file://${cwd}` || uri === rawCwd || uri === `file://${rawCwd}`
          }
        })
        if (!scoped) return { ok: false, stage: 'workspace' }
        const modifiedTs = row.last_modified_time ? Date.parse(row.last_modified_time) : NaN
        if (!Number.isFinite(modifiedTs) || modifiedTs < launchTs - 60_000) {
          return { ok: false, stage: 'launch' }
        }
        return { ok: true }
      } finally {
        db.close()
      }
    } catch {
      return allowMissingStore ? { ok: true } : { ok: false, stage: 'store' }
    }
  }

  if (probe.conversationId) {
    if (claimedByOthers.has(probe.conversationId)) return unresolved('claimed')
    const owner = inspectAgyConversationOwner(probe.conversationId, {
      home,
      agent,
      readFileSync: _deps.readTranscriptFileSync || fs.readFileSync,
    })
    if (owner.status === 'mismatch') return unresolved('owner')
    const summaryCheck = await checkSummaryRow(probe.conversationId, { allowMissingStore: true })
    if (!summaryCheck.ok) return unresolved(summaryCheck.stage)
    return { sessionId: probe.conversationId, conversationId: probe.conversationId, model: null, cwd }
  }

  if (probe.heldByOtherPid) return unresolved('claimed')
  if (processOwnedOnly) return unresolved('lock')

  const conversationId = readAgyLastConversationsPointer(rawCwd, {
    home,
    lastConversationsPath: _deps.lastConversationsPath || lastConversationsPath(home),
    readFileSync: _deps.readFileSync || fs.readFileSync,
  })
  if (!conversationId) return unresolved('conversations')
  if (claimedByOthers.has(conversationId)) return unresolved('claimed')

  const owner = inspectAgyConversationOwner(conversationId, {
    home,
    agent,
    readFileSync: _deps.readTranscriptFileSync || fs.readFileSync,
  })
  if (owner.status === 'mismatch') return unresolved('owner')
  if (probe.allAgyPids.length > 1 && owner.status !== 'verified') return unresolved('owner')

  const summaryCheck = await checkSummaryRow(conversationId, { allowMissingStore: false })
  if (!summaryCheck.ok) return unresolved(summaryCheck.stage)
  return { sessionId: conversationId, conversationId, model: null, cwd }
}
