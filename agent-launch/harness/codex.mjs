import fs from 'fs'
import { execFile } from 'child_process'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import { ledgerSessionId } from '../../agent-runtime/ledger-session-tail.mjs'
import {
  codexRolloutBelongsToAgent,
  codexRolloutHasOwnerEvidence,
  codexRolloutMatchesLaunch,
  resolveTranscript,
} from '../../agent-runtime/resolve-transcript.mjs'
import { activeEnvName, gitAuthorEnv } from '../identity.mjs'
import {
  normalizeCodexDeveloperInstructions,
  normalizeCodexModelInstructionsFile,
  normalizeCodexPersonality,
  resolveCodexModel,
  resolveCodexModelSelection,
} from '../models.mjs'
import { HOOK_TIMEOUT_SECONDS, PROMPT_HOOK_TIMEOUT_SECONDS, loginPrompt } from './claude.mjs'
import { agentHookCommand, writeHookAuthHeader } from './agent-hook-command.mjs'
import { agentModeHookCommand, laneHookBridgeCommand, nativeSpawnHookCommand } from './lane-hooks.mjs'
import { dnsAliasPreloadPath } from './dns-alias-preload.mjs'
import { exactTmuxWindowTarget } from '../../shared/tmux-target.mjs'
import { managedMcpCommand } from '../../shared/managed-mcp.mjs'

const CODEX_CONFIG_FILE = path.join(os.homedir(), '.codex', 'config.toml')
const execFileP = promisify(execFile)

export async function resolveLiveSessionIdentity({ agent, tmuxSession, tmuxArgs = [], tmuxSocket = null, now = Date.now, diagnose = false, processOwnedOnly = false, _deps = {} } = {}) {
  const unresolved = (failureStage) => diagnose ? { sessionId: null, jsonlPath: null, model: null, failureStage } : null
  const run = _deps.execFile || execFileP
  if (!tmuxSession) return unresolved('pane')
  const tmuxPrefix = tmuxSocket ? ['-S', tmuxSocket] : tmuxArgs
  let paneOut
  try {
    ;({ stdout: paneOut } = await run('tmux', [...tmuxPrefix, 'list-panes', '-t', exactTmuxWindowTarget(tmuxSession), '-F', '#{pane_pid}'], { timeout: 3000, encoding: 'utf8' }))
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
  const children = new Map()
  const runtimes = new Set()
  for (const line of psOut.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    if (!match) continue
    const [, pid, ppid, args] = match
    if (!children.has(ppid)) children.set(ppid, [])
    children.get(ppid).push(pid)
    if (/(?:^|\s|[/\\])codex(?:\.exe)?(?:\s|$)/.test(args)) runtimes.add(pid)
  }
  const runtimePids = codexRuntimeCandidates({ panePids, children, runtimes })
  if (!runtimePids.length) return unresolved('pid')
  const launchTs = Date.parse(agent?.registered_at || '') || (now() - 60_000)
  const jsonlPath = await resolveOwnedCodexTranscript({ runtimePids, agent, launchTs, processOwnedOnly,
    ...(_deps.resolveTranscriptImpl ? { resolveTranscriptImpl: _deps.resolveTranscriptImpl } : {}),
  })
  if (!jsonlPath) return unresolved('runtime-rollout')
  const sessionId = ledgerSessionId({ harness_kind: 'codex', jsonl_path: jsonlPath })
  if (!sessionId) return diagnose ? { sessionId: null, jsonlPath, model: null, failureStage: 'session-id' } : null
  // Observed means a transcript record, not a path — same rule as claude.mjs:
  // existence proves a launch attempt while a record proves a worker. An
  // unreadable or recordless rollout is not-yet; the polling loop keeps
  // waiting and the sweep retries after it gives up.
  let model = null
  let observedRecord = false
  try {
    for (const line of fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/).slice(0, 200)) {
      if (!line) continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      observedRecord = true
      const value = entry?.payload?.model || entry?.model || entry?.message?.model || entry?.payload?.message?.model || entry?.response?.model || entry?.payload?.response?.model
      if (typeof value === 'string' && value.trim()) { model = value.trim(); break }
    }
  } catch {
    return unresolved('transcript')
  }
  if (!observedRecord) return unresolved('transcript')
  return { sessionId, jsonlPath, model, ...(diagnose && !model ? { failureStage: 'model' } : {}) }
}

export async function resolveLiveSessionIdentityUntil({
  deadlineMs,
  intervalMs = 100,
  isProcessAlive = async () => true,
  now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  resolve = resolveLiveSessionIdentity,
  ...resolveOptions
} = {}) {
  const deadline = now() + Math.max(0, Number(deadlineMs) || 0)
  while (await isProcessAlive()) {
    const live = await resolve(resolveOptions)
    if (live?.sessionId) return live
    const remaining = deadline - now()
    if (remaining <= 0) return null
    await sleep(Math.min(Math.max(1, Number(intervalMs) || 100), remaining))
  }
  return null
}

export async function resolveOwnedCodexTranscript({
  runtimePids = [],
  agent,
  launchTs,
  processOwnedOnly = false,
  resolveTranscriptImpl = resolveTranscript,
} = {}) {
  const acceptTranscript = path =>
    codexRolloutBelongsToAgent(path, agent)
    || (!codexRolloutHasOwnerEvidence(path) && codexRolloutMatchesLaunch(path, agent, launchTs))
  for (const pid of runtimePids) {
    const owned = await resolveTranscriptImpl({
      pid,
      kind: 'codex',
      agent,
      launchTs,
      processOwnedOnly,
      acceptTranscript,
    })
    if (owned) return owned
  }
  if (!runtimePids.length) return null
  if (processOwnedOnly) return null
  return await resolveTranscriptImpl({
    pid: runtimePids[0],
    kind: 'codex',
    agent,
    launchTs,
    processOwnedOnly,
    acceptTranscript,
  })
}

export function codexRuntimeCandidates({ panePids = [], children = new Map(), runtimes = new Set() } = {}) {
  const ordered = []
  const seen = new Set()
  function visit(pid) {
    if (seen.has(pid)) return
    seen.add(pid)
    for (const child of children.get(pid) || []) visit(child)
    if (runtimes.has(pid)) ordered.push(pid)
  }
  for (const pid of panePids) visit(pid)
  return ordered
}

function sq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function tomlBasicString(value) {
  return JSON.stringify(String(value))
}

function cenv(key, value) {
  return `-c ${sq(`mcp_servers.tlda.env.${key}=${tomlBasicString(value)}`)}`
}

function cprojectTrust(cwd) {
  if (!cwd) return null
  const project = fs.realpathSync(cwd)
  return `-c ${sq(`projects.${tomlBasicString(project)}.trust_level="trusted"`)}`
}

function appendLaunchFlags(parts, harnessOptions = {}) {
  for (const flag of [...(harnessOptions.required || []), ...(harnessOptions.preferences || [])]) {
    if (typeof flag !== 'string' || !flag.trim()) continue
    if (!parts.includes(flag)) parts.push(flag)
  }
}

function passthroughConfigEnv(env = {}) {
  return ['TLDA_CONFIG_DIR', 'TLDA_AGENT_CONFIG_DIR', 'CODEX_HOME', 'CODEX_SESSIONS_DIR']
    .filter(key => env[key])
    .map(key => [key, String(env[key])])
}

export function resolveModel(model, options = {}) {
  return resolveCodexModel(model, options)
}

export function resolveModelSelection(model, options = {}) {
  return resolveCodexModelSelection(model, options)
}

export function ensureProjectTrusted(cwd, configFile = CODEX_CONFIG_FILE) {
  if (!cwd) return false
  const project = fs.realpathSync(cwd)
  const section = `[projects.${tomlBasicString(project)}]`
  let text = ''
  try {
    text = fs.readFileSync(configFile, 'utf8')
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  const sectionRe = new RegExp(`(^${section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\n)([\\s\\S]*?)(?=^\\[|\\s*$)`, 'm')
  const match = text.match(sectionRe)
  if (match) {
    let body = match[2]
    if (/^\s*trust_level\s*=\s*"trusted"\s*(?:#.*)?$/m.test(body)) return false
    if (/^\s*trust_level\s*=/m.test(body)) body = body.replace(/^\s*trust_level\s*=.*$/m, 'trust_level = "trusted"')
    else body = `trust_level = "trusted"\n${body}`
    text = `${text.slice(0, match.index + match[1].length)}${body}${text.slice(match.index + match[0].length)}`
  } else {
    const prefix = !text || text.endsWith('\n') ? '' : '\n'
    text = `${text}${prefix}\n${section}\ntrust_level = "trusted"\n`
  }
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  const tmp = `${configFile}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text)
  fs.renameSync(tmp, configFile)
  return true
}

export function buildCmd({
  fleetId,
  localAgentId,
  tmuxSession,
  model,
  effort,
  personality,
  developerInstructions,
  developer_instructions,
  modelInstructionsFile,
  model_instructions_file,
  modelOptions = {},
  name,
  cwd,
  api,
  dnsAlias = null,
  resumeId = null,
  env = process.env,
  config = {},
  harnessOptions = {},
} = {}) {
  const processEnv = [
    ...Object.entries(harnessOptions.env || {}).map(([key, value]) => `${key}=${sq(value)}`),
    'CODEX_CI=1',
    ...(fleetId ? [`FLEET_ID=${sq(fleetId)}`] : []),
    ...(localAgentId ? [`FLEET_LOCAL_ID=${sq(localAgentId)}`] : []),
    ...(localAgentId ? [`FLEET_MINT_ID=${sq(localAgentId)}`] : []),
    `FLEET_TMUX_SESSION=${sq(tmuxSession)}`,
    'FLEET_HARNESS=codex',
  ]
  // Fresh spawn names can still be tentative before server confirm/rename;
  // GIT_AUTHOR_EMAIL carries the stable fleet id for authoritative attribution.
  processEnv.push(...gitAuthorEnv(fleetId || localAgentId, name).map(v => sqEnv(v)))
  if (name) processEnv.push(`FLEET_NAME=${sq(name)}`)
  if (env.TLDA_MACHINE_ID) processEnv.push(`TLDA_MACHINE_ID=${sq(env.TLDA_MACHINE_ID)}`)
  for (const [key, value] of passthroughConfigEnv(env)) processEnv.push(`${key}=${sq(value)}`)
  const dnsAliasPreload = dnsAlias ? dnsAliasPreloadPath() : null
  if (dnsAlias && dnsAliasPreload) {
    processEnv.push(`NODE_OPTIONS=${sq(`--require=${dnsAliasPreload}`)}`)
    processEnv.push(`TLDA_NODE_DNS_ALIAS_HOST=${sq(dnsAlias.host)}`)
    processEnv.push(`TLDA_NODE_DNS_ALIAS_ADDR=${sq(dnsAlias.address)}`)
  }
  const parts = [...processEnv, 'codex', '--no-alt-screen']
  // A release notification is interactive and can stop a fresh mint before it
  // logs in, leaving a live tmux session with no attachable daemon route.
  parts.push(`-c ${sq('check_for_update_on_startup=false')}`)
  // Hooks are one curl each to the server's /api/fleet/agent-hook
  // (agent-hook-command.mjs), in presence-only mode: Codex status comes from
  // other evidence, so these posts carry no activity edge and only bring back
  // the presence line (server/lib/presence-context.mjs) and, at turn start,
  // the native-subagent delivery obligations. PreToolUse runs in the
  // background so it never holds up the tool.
  const hookCommand = agentHookCommand({
    api,
    fleetId,
    dnsAlias,
    headerFile: fleetId ? writeHookAuthHeader() : null,
    presenceOnly: true,
  })
  const fleet = Boolean(fleetId || localAgentId)
  const agentConfigDir = harnessOptions?.env?.TLDA_AGENT_CONFIG_DIR || env?.TLDA_AGENT_CONFIG_DIR || null
  const preToolEntries = []
  if (fleet) {
    const modeHook = tomlBasicString(agentModeHookCommand())
    preToolEntries.push(`{hooks=[{type="command",command=${modeHook},timeout=5}]}`)
    const spawnGate = tomlBasicString(nativeSpawnHookCommand())
    preToolEntries.push(`{matcher="^((functions|collaboration)[./])?spawn_agent$",hooks=[{type="command",command=${spawnGate},timeout=15}]}`)
  }
  if (agentConfigDir) {
    const lanePre = tomlBasicString(laneHookBridgeCommand({ event: 'PreToolUse', harness: 'codex', agentConfigDir, codexComplementOnly: true }))
    preToolEntries.push(`{hooks=[{type="command",command=${lanePre},timeout=15}]}`)
  }
  if (hookCommand) {
    const hook = tomlBasicString(hookCommand)
    preToolEntries.push(`{hooks=[{type="command",command=${hook},timeout=${HOOK_TIMEOUT_SECONDS},async=true}]}`)
  }
  if (hookCommand || preToolEntries.length > 0 || agentConfigDir) {
    parts.push('--dangerously-bypass-hook-trust')
    parts.push(`-c ${sq('features.hooks=true')}`)
  }
  if (hookCommand) {
    const hook = tomlBasicString(hookCommand)
    parts.push(`-c ${sq(`hooks.UserPromptSubmit=[{hooks=[{type="command",command=${hook},timeout=${PROMPT_HOOK_TIMEOUT_SECONDS}}]}]`) }`)
    parts.push(`-c ${sq(`hooks.SessionStart=[{hooks=[{type="command",command=${hook},timeout=${HOOK_TIMEOUT_SECONDS}}]}]`) }`)
  }
  if (preToolEntries.length > 0) {
    parts.push(`-c ${sq(`hooks.PreToolUse=[${preToolEntries.join(',')}]`)}`)
  }
  if (agentConfigDir) {
    const lanePost = tomlBasicString(laneHookBridgeCommand({ event: 'PostToolUse', harness: 'codex', agentConfigDir, codexComplementOnly: true }))
    parts.push(`-c ${sq(`hooks.PostToolUse=[{hooks=[{type="command",command=${lanePost},timeout=15}]}]`)}`)
  }
  const trustOverride = cprojectTrust(cwd)
  if (trustOverride) parts.push(trustOverride)
  if (resumeId) {
    parts.push(`resume ${sq(resumeId)}`)
    parts.push(cenv('CODEX_THREAD_ID', resumeId))
  }
  parts.push(cenv('CODEX_CI', '1'))
  if (fleetId) parts.push(cenv('FLEET_ID', fleetId))
  if (localAgentId) parts.push(cenv('FLEET_LOCAL_ID', localAgentId))
  if (localAgentId) parts.push(cenv('FLEET_MINT_ID', localAgentId))
  if (name) parts.push(cenv('FLEET_NAME', name))
  parts.push(cenv('FLEET_HARNESS', 'codex'))
  parts.push(cenv('FLEET_TMUX_SESSION', tmuxSession))
  const configName = activeEnvName(config, env)
  if (configName) parts.push(cenv('TLDA_ENV', configName))
  if (env.TLDA_MACHINE_ID) parts.push(cenv('TLDA_MACHINE_ID', env.TLDA_MACHINE_ID))
  if (env.TLDA_MACHINE_ID && configName) parts.push(cenv('FLEET_DAEMON_KEY', `${env.TLDA_MACHINE_ID}:${configName}`))
  for (const [key, value] of passthroughConfigEnv(env)) parts.push(cenv(key, value))
  if (dnsAlias && dnsAliasPreload) {
    parts.push(cenv('NODE_OPTIONS', `--require=${dnsAliasPreload}`))
    parts.push(cenv('TLDA_NODE_DNS_ALIAS_HOST', dnsAlias.host))
    parts.push(cenv('TLDA_NODE_DNS_ALIAS_ADDR', dnsAlias.address))
  }
  const resolvedEffort = effort ?? modelOptions?.effort ?? harnessOptions?.effort ?? null
  const resolvedPersonality = normalizeCodexPersonality(
    personality ?? modelOptions?.personality ?? harnessOptions?.personality,
  )
  // In `~/.codex/models_cache.json`, GPT-5 models expand `personality`
  // (`friendly | pragmatic | none`) in `instructions_template`, whereas GPT-6
  // models (`gpt-6*`) hardcode `# Personality` directly in
  // `model_messages.instructions_template` with no `{{ personality }}`
  // placeholder (`instructions_variables` is absent). On GPT-6 models,
  // `developer_instructions` (or `model_instructions_file`) is what steers
  // behavior at developer-message priority.
  const resolvedDeveloperInstructions = normalizeCodexDeveloperInstructions(
    developerInstructions
      ?? developer_instructions
      ?? modelOptions?.developerInstructions
      ?? modelOptions?.developer_instructions
      ?? harnessOptions?.developerInstructions
      ?? harnessOptions?.developer_instructions,
  )
  const rawInstructionsFile = normalizeCodexModelInstructionsFile(
    modelInstructionsFile
      ?? model_instructions_file
      ?? modelOptions?.modelInstructionsFile
      ?? modelOptions?.model_instructions_file
      ?? harnessOptions?.modelInstructionsFile
      ?? harnessOptions?.model_instructions_file,
  )
  const resolvedInstructionsFile = rawInstructionsFile?.startsWith('~/')
    ? path.join(env.HOME || os.homedir(), rawInstructionsFile.slice(2))
    : rawInstructionsFile

  if (model) parts.push(`-m ${sq(model)}`)
  if (resolvedEffort) parts.push(`-c ${sq(`model_reasoning_effort=${tomlBasicString(resolvedEffort)}`)}`)
  if (resolvedPersonality) parts.push(`-c ${sq(`personality=${tomlBasicString(resolvedPersonality)}`)}`)
  if (resolvedDeveloperInstructions) parts.push(`-c ${sq(`developer_instructions=${tomlBasicString(resolvedDeveloperInstructions)}`)}`)
  if (resolvedInstructionsFile) parts.push(`-c ${sq(`model_instructions_file=${tomlBasicString(resolvedInstructionsFile)}`)}`)
  if (cwd) parts.push(`-C ${sq(cwd)}`)
  // The code decides no sandbox/permission argument. Every launch flag — including
  // the sandbox setting — comes from the daemon config (harnessOptions) and is
  // appended here. Containment is whatever the config specifies (fence and/or a
  // harness sandbox flag); the code only passes it through.
  appendLaunchFlags(parts, harnessOptions)
  const mcp = managedMcpCommand({ envName: configName })
  parts.push(`-c ${sq(`mcp_servers.tlda.command=${tomlBasicString(mcp.command)}`)}`)
  parts.push(`-c ${sq(`mcp_servers.tlda.args=${JSON.stringify(mcp.args)}`)}`)
  // Codex defaults `features.apps=true`, which when authenticated via ChatGPT
  // OAuth starts the built-in `codex_apps` MCP bridge and imports the account's
  // hosted ChatGPT TLDA connector (`mcp__codex_apps__tlda_*`) alongside the
  // seat's native stdio `mcp_servers.tlda`. Placed after `appendLaunchFlags` so
  // no daemon-configured launch flag can re-enable `features.apps`.
  parts.push(`-c ${sq('features.apps=false')}`)
  return parts.join(' ')
}

function sqEnv(entry) {
  const [key, ...rest] = String(entry).split('=')
  return `${key}=${sq(rest.join('='))}`
}

export function resumeId(handle) {
  const id = handle?.rolloutId || null
  if (!id) return null
  const match = String(id).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)
  return match ? match[1] : id
}

export function kickoffPrompt(name, { readProjectGuidance = true } = {}) {
  const projectGuidance = readProjectGuidance
    ? ' Then, before task work, read the project guidance in AGENTS.md if it exists. Do not read CLAUDE.md; in this repo it is a template source for AGENTS.md, not agent-facing guidance. Follow the guidance you find.'
    : ''
  return `${loginPrompt()}${projectGuidance} If a tool blocks on required skill(s), read each required SKILL.md path named in the block in full with your native file-reading tool (or call dismiss with a specific reason when a skill genuinely does not apply), then retry the blocked tool.`
}
