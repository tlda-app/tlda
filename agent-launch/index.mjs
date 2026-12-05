import { SpawnLibrarian } from '../shared/spawn-librarian.ts'
import { activeEnvName, mintSessionName, newLocalAgentId, repoRoot, resolveDnsAlias, resolveSpawnCwd, sanitizeSessionName } from './identity.mjs'
import { botLaunchFromDeclaration } from '../shared/bot-declaration.mjs'
import { readDaemonConfigForCwd, withDaemonModelAliases } from './permission-ledger.mjs'
import { createLocalAgentLedger } from './local-agent-ledger.mjs'
import { MintStore, resolveMintFacts } from '../daemon/mint-store.mjs'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeSpawnModelKwargs } from './models.mjs'
import { getMachineId } from '../shared/config.mjs'
import { checkFreshNameAvailable, ensureServer, findAgent, markAgentDead, resolveApi, wsMintShell, wsReserveShell } from './register.mjs'
import { findLiveSessionProcess, injectCodexPrompt, livePaneDescription, rendezvousAgyKickoff, sessionHasRuntime, sessionRuntimeState, spawnTmux, submitParkedKickoff, terminateTmuxSession, uniqueSessionName, privateLaunchCommand } from './tmux.mjs'
import { wrapSandboxCmd } from './fence.mjs'
import { resolveLaunchPolicy, permissionMetadata } from './permissions.mjs'
import { ensureModeAtMint } from './agent-mode-file.mjs'
import { isEnforcedHarness } from '../shared/agent-mode.mjs'
import { resolveCodexResumeHandle } from '../agent-runtime/codex-resume-resolver.mjs'
import {
  agentConfigDirForSessionPath,
  claudeProjectsBaseForConfig,
  codexRolloutPath,
  findClaudeSession,
  isRespawnIdentityCaughtUp,
  moveClaudeSession,
  resolveClaudeSessionBase,
  scanClaudeSessionIdentity,
  scanCodexRolloutIdentity,
  stripSyntheticTail,
} from './resume.mjs'
import * as agy from './harness/agy.mjs'
import * as claude from './harness/claude.mjs'
import * as codex from './harness/codex.mjs'
import * as goose from './harness/goose.mjs'
import * as muse from './harness/muse.mjs'
import * as bot from './harness/bot.mjs'
import { liveIdentityResolverMap } from './live-identity-resolvers.mjs'
import { assertClaudeCenterModel, claudeAccountLaneDir, defaultClaudeAccountToken, resolveClaudeCenterLaunch } from './claude-center.mjs'
import { randomUUID } from 'node:crypto'

// Whether this launch must DISCOVER its session id after the process starts,
// rather than already knowing it. Exported so the decision can be tested
// without driving a whole launch -- it had no coverage at all, which is how a
// harness-name gate survived here after six others were derived away.
export function identityIsDiscoveredAfterLaunch({ requestedKind, freshSessionId, resolvers }) {
  // We minted one: nothing to discover. This is claude, via --session-id.
  if (freshSessionId) return false
  // Nobody can resolve one: discovery would poll to its deadline and find
  // nothing. This is goose, and any adapter that has not exported a resolver.
  return Boolean(resolvers?.[requestedKind])
}

import { assertAgyKickoffDelivered, assertCodexKickoffDelivered, recordKickoffFailure } from './launch-result.mjs'

export class SpawnError extends Error {
  constructor(reason, message, detail = {}) {
    super(message)
    this.name = 'SpawnError'
    this.reason = reason
    this.code = reason
    this.detail = detail
  }
}

function toSpawnError(e, reason = 'launch-failed', detail = {}) {
  if (e instanceof SpawnError) return e
  const message = typeof e?.message === 'string'
    ? e.message
    : (e?.message ? JSON.stringify(e.message) : String(e))
  return new SpawnError(reason, message, detail)
}

function emitLifecycle(params, event, data = {}) {
  try {
    params.onLifecycleEvent?.(event, data)
  } catch (error) {
    params.lifecycleErrors ||= []
    params.lifecycleErrors.push({
      event,
      error: error?.message || String(error),
    })
  }
}

function lifecycleOutcome(params) {
  return params.lifecycleErrors?.length
    ? { lifecycle_errors: [...params.lifecycleErrors] }
    : {}
}

const BOT_MODEL_SPEC = {
  alias: 'bot',
  id: 'bot',
  model: 'bot',
  harness: 'bot',
  kind: 'bot',
  provider: 'bot',
  group: 'bot',
  level: null,
  description: 'local JavaScript bot harness',
  options: {},
  tags: [],
  available: true,
  verified: true,
}

const ADAPTERS = { agy, claude, codex, goose, muse, bot }

function metadataOf(agent) {
  const meta = agent?.metadata || {}
  if (typeof meta === 'string') {
    try {
      return JSON.parse(meta)
    } catch {
      return {}
    }
  }
  return meta && typeof meta === 'object' ? meta : {}
}

function modelKwargs(params = {}, extra = {}) {
  return {
    ...(params.modelOptions && typeof params.modelOptions === 'object' && !Array.isArray(params.modelOptions) ? params.modelOptions : {}),
    ...(params.effort ? { effort: params.effort } : {}),
    ...extra,
  }
}

function applyNormalizedOptions(params = {}, modelSpec = {}) {
  if (!params.effort && modelSpec.normalizedOptions?.effort) params.effort = modelSpec.normalizedOptions.effort
  params.modelOptions = {
    ...(params.modelOptions && typeof params.modelOptions === 'object' && !Array.isArray(params.modelOptions) ? params.modelOptions : {}),
    ...(modelSpec.normalizedOptions || {}),
  }
}

export function spawnOptionMetadata(params = {}, modelSpec = {}) {
  const normalizedOptions = modelSpec?.normalizedOptions && typeof modelSpec.normalizedOptions === 'object' && !Array.isArray(modelSpec.normalizedOptions)
    ? modelSpec.normalizedOptions
    : {}
  const explicitOptions = params.modelOptions && typeof params.modelOptions === 'object' && !Array.isArray(params.modelOptions)
    ? params.modelOptions
    : {}
  const mergedOptions = { ...normalizedOptions, ...explicitOptions }
  const clean = {}
  for (const [key, value] of Object.entries(mergedOptions)) {
    if (value != null && value !== '') clean[key] = String(value)
  }
  if (clean.effort == null && params.effort != null && params.effort !== '') {
    clean.effort = String(params.effort)
  }
  // The launch warnings go on the row for the same reason the options do: the
  // mint is the only place that knows them, and until now the only copy went
  // into the minting agent's reply text and was then gone. Skip, 2026-10-10:
  // "i have zero visability into effort levels" / "'launch warnings' should
  // appear as like, fucking a warning icon next to the agents name in chat".
  // An agent still RUNNING at a warned configuration was unreadable from any
  // surface, which is how a seat gets minted past a warning and nobody can
  // see it afterwards.
  const raw = Array.isArray(modelSpec?.normalizedModelRequest?.warnings)
    ? modelSpec.normalizedModelRequest.warnings
    : (Array.isArray(params.launchWarnings) ? params.launchWarnings : [])
  const launchWarnings = raw
    .filter(w => w && w.message)
    .map(w => ({
      option: String(w.option || ''),
      value: String(w.value || ''),
      model: String(w.model || ''),
      message: String(w.message),
    }))
  return {
    optionsRecorded: true,
    modelOptions: clean,
    ...(clean.effort ? { effort: clean.effort } : {}),
    ...(launchWarnings.length ? { launchWarnings } : {}),
  }
}

export function launchMetadataFromRecipe(recipe = {}, { permissionGrant = null } = {}) {
  const hasRecipe = Boolean(recipe && typeof recipe === 'object' && Object.keys(recipe).length > 0)
  const resolvedGrant = permissionGrant || recipe?.permissionGrant || null
  if (!hasRecipe && !resolvedGrant) return null
  const model = recipe?.modelSpec?.alias || recipe?.model || null
  const optionMeta = hasRecipe
    ? spawnOptionMetadata(
        {
          effort: recipe.effort,
          modelOptions: recipe.modelOptions,
          launchWarnings: recipe.launchWarnings,
        },
        recipe.modelSpec || {},
      )
    : {}
  // Who asked for the mint, so the server can record whose agent it is.
  const mintedBy = typeof recipe?.requester?.id === 'string' && recipe.requester.id.startsWith('fleet:')
    ? recipe.requester.id
    : null
  return {
    ...(model ? { model: String(model) } : {}),
    ...(resolvedGrant ? { permissionGrant: resolvedGrant } : {}),
    ...optionMeta,
    ...(mintedBy ? { mintedBy } : {}),
  }
}

function resolveLaunchSpec(rawModel, config, kwargs = {}) {
  const normalized = normalizeSpawnModelKwargs({ ...kwargs, model: rawModel }, { config })
  return {
    ...normalized.spec,
    normalizedOptions: normalized.options,
    normalizedModelRequest: normalized,
  }
}

function defaultModelForHarness(config = {}, harness = '') {
  const target = String(harness || '').trim().toLowerCase()
  if (!target) return null
  const values = config?.modelCatalog?.values && typeof config.modelCatalog.values === 'object'
    ? config.modelCatalog.values
    : config?.modelSpecs
  if (!values || typeof values !== 'object') return null
  const found = Object.values(values).find(spec => String(spec?.harness || spec?.kind || '').trim().toLowerCase() === target)
  return found?.alias || found?.name || null
}

function modelForRespawn(params, meta, config) {
  if (params.model) return params.model
  if (meta.kind && meta.model) {
    const recorded = resolveLaunchSpec(meta.model, config)
    if (recorded.harness === meta.kind) return meta.model
  }
  if (!meta.kind) return null
  const model = defaultModelForHarness(config, meta.kind)
  if (!model) {
    throw new SpawnError('launch-failed', `no configured model alias for recorded ${meta.kind} wake; repair daemon model config or pass --model`, { kind: meta.kind })
  }
  return model
}

function traceSpawnDecision(label, detail) {
  const payload = {
    ts: new Date().toISOString(),
    ...detail,
  }
  process.stderr.write(`[spawn-trace] ${label} ${JSON.stringify(payload)}\n`)
}

function resolveAdapterModel(adapter, rawModel, config, modelSpec = null) {
  const spec = modelSpec || resolveLaunchSpec(rawModel, config)
  if (adapter.resolveModelSelection) {
    const selection = adapter.resolveModelSelection(spec.alias, { config })
    return { model: selection.model, provider: selection.provider, selection, spec }
  }
  return { model: spec.id, provider: spec.provider || null, selection: null, spec }
}

// A recorded model spec is authoritative: relaunching an agent reproduces
// the conditions it was launched under rather than re-resolving its recipe
// against today's catalog, where an alias may have been repurposed onto
// another harness (the 2026-09-26 `muse` rename orphaned every claude agent
// recorded under it). Complete means carrying the launch: id, provider, and
// the harness it was recorded for.
function recordedSpecUsable(modelSpec, requestedKind) {
  return !!modelSpec
    && typeof modelSpec.id === 'string' && !!modelSpec.id
    && typeof modelSpec.harness === 'string'
    && modelSpec.harness === requestedKind
}

function resolveLaunchModel(adapter, rawModel, config, { modelSpec = null, requestedKind = null } = {}) {
  if (modelSpec && typeof modelSpec.id === 'string' && modelSpec.id && typeof modelSpec.harness === 'string') {
    // The spec names its harness: either it matches this launch and is used
    // whole (id, provider, flags, env — the recorded launch conditions), or
    // it fails loud here. Falling through to the catalog would silently
    // substitute today's meaning of the alias for the recorded one.
    if (!recordedSpecUsable(modelSpec, requestedKind)) {
      const alias = modelSpec.alias || modelSpec.id
      throw new SpawnError(
        'model-harness-mismatch',
        `recorded model "${alias}" was launched for harness "${modelSpec.harness}", not "${requestedKind}"`,
        { alias, model_id: modelSpec.id, recorded_harness: modelSpec.harness, requested_harness: requestedKind },
      )
    }
    return { model: modelSpec.id, provider: modelSpec.provider || null, selection: null, spec: modelSpec }
  }
  return resolveAdapterModel(adapter, rawModel, config, modelSpec)
}

function directModelConfig(kind, model) {
  const harness = String(kind || '').trim().toLowerCase()
  const id = String(model || '').trim()
  if (!harness) throw new SpawnError('launch-failed', 'doctor yolo requires a harness kind', {})
  if (!id) throw new SpawnError('launch-failed', 'doctor yolo requires --model', {})
  const spec = {
    alias: id,
    id,
    model: id,
    provider: harness,
    harness,
    kind: harness,
    group: harness,
    level: null,
    description: 'doctor-yolo direct model',
    options: {},
    tags: [],
    available: true,
    verified: true,
  }
  return {
    modelSpecs: { [id]: spec },
    modelCatalog: { default: id, values: { [id]: spec } },
    harnessOptions: {},
    permissionProfiles: {},
    defaultPermissionProfile: null,
  }
}

export function resolveHarnessAgentConfigDir(effectiveDir, requestedKind, { existsSync: checkExists = existsSync } = {}) {
  const candidate = path.join(effectiveDir, requestedKind)
  if (checkExists(candidate)) return candidate
  if (requestedKind === 'agy' || requestedKind === 'muse') {
    const codexFallback = path.join(effectiveDir, 'codex')
    if (checkExists(codexFallback)) return codexFallback
  }
  return candidate
}

function spawnEnv(params = {}, config = {}, requestedKind = '', { resume = false } = {}) {
  const env = { ...process.env }
  if (params.activeEnvName) env.TLDA_ENV = params.activeEnvName
  if (params.machineId) env.TLDA_MACHINE_ID = params.machineId
  // Restored 2026-09-20 after the July self-reverts (d3d64b8c, 85bae3e9a):
  // same-author self-reverts, minutes after their own originals, one 90-minute
  // window, bare titles with no body, nothing touching the idea since. That is
  // a sweep aborting its own change, not a team rejecting it — so restore,
  // not redesign. The project's .tlda-daemon.yaml names its lane bundle via
  // agentConfigDir; each harness reads its own variable off the launch call.
  const agentConfigDir = config.agentConfigDir
  if (requestedKind === 'claude' && params.claudeCenter !== undefined && !agentConfigDir) {
    throw Object.assign(new Error('Claude account selection requires a configured Claude lane'), { permanent: true })
  }
  if (requestedKind === 'claude' && !agentConfigDir) {
    // No lane: the session stays in the default tree, but the account switch,
    // not a token inherited from the launcher's shell, decides who it bills to.
    const selected = defaultClaudeAccountToken({ accounts: config.accounts })
    if (selected) env.CLAUDE_CODE_OAUTH_TOKEN = selected.oauthToken
  }
  if (agentConfigDir) {
    // Claude center (Max vs Team account) applies only to claude lanes:
    // a launch follows its explicit account or daemon.yaml's default. A resume
    // keeps its original tree. Presence of CLAUDE_CODE_OAUTH_TOKEN in
    // this env means "center-selected", so an inherited one is dropped.
    let effectiveDir = agentConfigDir
    if (requestedKind === 'claude') {
      delete env.CLAUDE_CODE_OAUTH_TOKEN
      const center = resolveClaudeCenterLaunch({ agentConfigDir, resume, center: params.claudeCenter, accounts: config.accounts })
      if (center) {
        effectiveDir = center.agentConfigDir
        env.CLAUDE_CODE_OAUTH_TOKEN = center.oauthToken
      }
    }
    const harnessConfigDir = path.join(effectiveDir, requestedKind)
    if (requestedKind === 'codex') {
      env.TLDA_AGENT_CONFIG_DIR = harnessConfigDir
      env.CODEX_HOME = harnessConfigDir
    }
    if (requestedKind === 'claude') {
      env.TLDA_AGENT_CONFIG_DIR = harnessConfigDir
      env.CLAUDE_CONFIG_DIR = harnessConfigDir
    }
    if (requestedKind === 'goose') {
      env.TLDA_AGENT_CONFIG_DIR = harnessConfigDir
      env.AGENTS_HOME = harnessConfigDir
    }
    if (requestedKind === 'agy' || requestedKind === 'muse') {
      env.TLDA_AGENT_CONFIG_DIR = resolveHarnessAgentConfigDir(effectiveDir, requestedKind)
    }
  }
  return env
}

function shellReservationOptions(params = {}) {
  return params.shellReservationTimeoutMs ? { timeoutMs: params.shellReservationTimeoutMs } : {}
}

async function buildCommand({ requestedKind, adapter, fleetId, localAgentId, tmuxSession, model, modelProvider = null, name, cwd, effort, permissionMode, permissionGrant, api, dnsAlias, resumeId = null, freshSessionId = null, includePrompt = true, leasePolicy = null, enforceFence = false, harnessOptions = {}, config = undefined, env = process.env, botScript = null, botName = null, botPidFile = null, botHeartbeatFile = null, botWaitChannel = null, botEnv = null }) {
  let cmd
  let sendKeys = false
  // The interaction-mode file must exist before the agent's first tool call,
  // because the gate hook fails closed on its absence. This sits in
  // buildCommand rather than at each caller because every launch path --
  // mint, fresh, respawn, refresh, session -- converges here, and a woken
  // agent needs a mode exactly as much as a newly minted one. The hook is
  // installed a few lines below, so the file and its reader are created
  // together.
  //
  // Default `write`: an agent that comes up unable to act is the failure this
  // avoids, which matters most in an emergency. An
  // existing mode is kept, so a wake never promotes an agent out of Talk.
  //
  // `fleetId` is frequently null here -- a fresh mint's server id is not
  // resolved until registration lands -- which is why the file is keyed on the
  // local id too and why the hook accepts either.
  //
  // Enforced harnesses (claude, codex, muse, agy): retired harnesses such as
  // goose install no gate, and writing them a mode file would show a mode in
  // the UI for an agent nothing is enforcing against.
  let modeAtLaunch = null
  if (isEnforcedHarness(requestedKind)) {
    modeAtLaunch = ensureModeAtMint({ localAgentId, fleetId, setBy: 'launch', env })
  }
  if (requestedKind === 'codex') {
    // Codex reads trust from the HOME of the process we are about to launch.
    // The daemon can deliberately launch with an isolated HOME, so writing the
    // daemon user's config here leaves the child at an interactive trust prompt
    // before MCP starts and login can ever happen.
    codex.ensureProjectTrusted(cwd, path.join(env.HOME || os.homedir(), '.codex', 'config.toml'))
    // Permissions come from the daemon config, not from computed harness logic:
    // codex launches with its own sandbox off and the fence (from the grant)
    // does the containment. The code just passes args + harness config + fence.
    cmd = codex.buildCmd({
      fleetId,
      localAgentId,
      tmuxSession,
      model,
      modelProvider,
      effort,
      name,
      cwd,
      api,
      dnsAlias,
      resumeId,
      config,
      env,
      harnessOptions,
    })
    sendKeys = true
  } else if (requestedKind === 'agy') {
    // Trust pre-seed (the codex ensureProjectTrusted precedent) keeps the
    // dialog out of the mint path; the kickoff rides --prompt-interactive
    // because paste-and-submit cannot deliver it (measured: ~20 chars/sec
    // digestion, Enter submits no long single line). Per-agent MCP identity
    // needs no file: the MCP child inherits agy's FLEET_* (measured).
    agy.ensureAgyProjectTrusted(cwd, env.HOME || os.homedir())
    cmd = agy.buildCmd({
      fleetId,
      localAgentId,
      tmuxSession,
      model,
      name,
      cwd,
      effort,
      api,
      dnsAlias,
      resumeId,
      includePrompt,
      config,
      env,
      harnessOptions,
    })
    sendKeys = true
  } else {
    cmd = adapter.buildCmd({
      cwd,
      fleetId,
      localAgentId,
      tmuxSession,
      model,
      modelProvider,
      effort,
      mode: permissionMode,
      permissionGrant,
      name,
      api,
      dnsAlias,
      resumeId,
      freshSessionId,
      config,
      env,
      includePrompt,
      harnessOptions,
      botScript,
      botName,
      botPidFile,
      botHeartbeatFile,
      botWaitChannel,
      botEnv,
    })
  }
  let cleanupCommand = null
  if (requestedKind === 'claude') {
    const prepared = privateLaunchCommand(cmd)
    cmd = prepared.cmd
    cleanupCommand = prepared.cleanup
  }
  const commandBeforeFence = cmd
  // Enforce the seatbelt whenever the lease declares secret denies. With the
  // permissive seatbelt runner (allow-all except secrets + scoped writes) this is
  // fence-but-don't-trap: ps/reads/writes work, only secrets are blocked. Deny-free
  // leases stay unwrapped, so the wide-open (no-fence) case is unchanged.
  const leaseHasDenies = !!(leasePolicy && ((leasePolicy.deny_read_roots || []).length || (leasePolicy.deny_write_roots || []).length))
  const effectiveEnforce = enforceFence || leaseHasDenies
  try {
    if (leasePolicy) cmd = wrapSandboxCmd(cmd, leasePolicy, { api, dnsAlias, enforce: effectiveEnforce })
  } catch (error) {
    cleanupCommand?.()
    throw error
  }
  return {
    cmd,
    sendKeys,
    cleanupCommand,
    commandTrace: {
      modeAtLaunch: modeAtLaunch
        ? { mode: modeAtLaunch.mode, written: modeAtLaunch.written, kept: modeAtLaunch.kept }
        : null,
      hasLeasePolicy: !!leasePolicy,
      wrappedByFence: !!leasePolicy && !!effectiveEnforce,
      commandContainsFence: /(?:^|['"\s/])fence(?:['"\s]|$)/.test(cmd),
      commandContainsCodexYolo: cmd.includes('--dangerously-bypass-approvals-and-sandbox') || cmd.includes('--yolo'),
      commandContainsDangerSandbox: cmd.includes('danger-full-access'),
      harnessOptions,
      commandBeforeFence,
    },
  }
}

// A launch never replaces a live pane. Say what the pane holds: "a live harness
// runtime" was reported for a pane at a bare shell prompt whose harness had
// exited, and the wake kept failing under that name all night
// (classroom-deputy-sol, 2026-12-05).
async function declinedLaunchMessage(tmuxSession, params = {}) {
  const probe = params._deps?.sessionRuntimeState || sessionRuntimeState
  const holds = await livePaneDescription(tmuxSession, { tmuxSocket: params.tmuxSocket }, { probe })
  return `tmux session ${tmuxSession} already has ${holds}; a launch never replaces a live pane`
}

// A fresh mint whose kickoff never landed is a failed mint, and the harness it
// started is ours to stop: nothing else will. The server's retirement did not
// reach the daemon for disk-triage (2026-12-05), and a harness that never had a
// turn has no idle evidence, so automatic hibernation never considered it. Its
// Codex ran for six hours holding a cap slot. A wake is left as it was: the
// session it resumed has history.
async function stopUndeliveredMint(assertDelivered, { tmuxSession, resumeId, params }) {
  try {
    assertDelivered()
  } catch (error) {
    if (resumeId) throw error
    const terminate = params._deps?.terminateTmuxSession || terminateTmuxSession
    const stopped = await Promise.resolve(terminate(tmuxSession, { tmuxSocket: params.tmuxSocket }))
      .then(gone => gone !== false ? 'stopped' : 'still present after kill-session', e => `not stopped: ${e?.message || e}`)
    error.message += `; the session this mint started, ${tmuxSession}, was ${stopped}`
    throw error
  }
}

async function spawnPreparedCommand(params, spawnFn, cleanupCommand, ...args) {
  let launched = false
  const options = args[3] || (args[3] = {})
  const report = options.report || (options.report = {})
  try {
    await params.onBeforeProcessStart?.({ tmuxSession: args[0] })
    launched = await spawnFn(...args)
    return launched
  } finally {
    // spawnTmux records the pane as soon as it creates/respawns it, including
    // when later setup throws. Cleanup may target only that observed pane.
    if (report.paneId) params.onProcessCreated?.({ tmuxSession: args[0], paneId: report.paneId })
    // spawnTmux returns false only when it declined: the session already has
    // a live pane, or respawning its dead pane failed. Neither created a process.
    else if (launched === false) params.onProcessNotStarted?.({ tmuxSession: args[0] })
    if (!launched) cleanupCommand?.()
  }
}

async function assertSessionNotAlreadyRunning({
  name,
  harness,
  sessionId,
  mintId,
  fleetId,
  envName = null,
  daemonKey = null,
  botScript = null,
  botPidFile = null,
  botHeartbeatFile = null,
  deps = null,
}) {
  if (!sessionId) return
  const findLive = deps?.findLiveSessionProcess || findLiveSessionProcess
  const live = await findLive({
    harness,
    sessionId,
    mintId,
    fleetId,
    envName,
    daemonKey,
    botScript,
    botPidFile,
    botHeartbeatFile,
    ...(deps?.readProcessSnapshot ? { readProcessSnapshot: deps.readProcessSnapshot } : {}),
    ...(deps?.readOpenFiles ? { readOpenFiles: deps.readOpenFiles } : {}),
  })
  if (!live) return
  const error = new SpawnError(
    'session-already-running',
    `cannot resume ${name}: session ${sessionId} is already running in a live ${harness} process (pid ${live.pid})`,
    {
      session_id: sessionId,
      mint_id: mintId || null,
      fleet_id: fleetId || null,
      harness,
      pid: live.pid,
      matched_by: live.matchedBy,
    },
  )
  error.permanent = true
  throw error
}

// Low-level executor for the daemon mint core. It launches one fresh harness
// process and reports only process facts. It does not create/request a Fleet
// seat, join identities, poll server state, or write either identity ledger.
export async function launchMintProcess(params) {
  const api = (params._deps?.resolveApi || resolveApi)()
  const name = params.name || `agent-${Date.now().toString(36).slice(-4)}`
  const mintId = params.mintId || params.mint_id || newLocalAgentId()
  const declaredLaunch = botLaunchFromDeclaration(mintId, { repoRoot: repoRoot() })
  const fleetId = params.fleetId || params.fleet_id || null
  const cwd = resolveSpawnCwd(params.cwd)
  const config = params.config ?? withDaemonModelAliases({}, readDaemonConfigForCwd(cwd))
  const explicitKind = String(params.requestedKind || params.kind || '').trim().toLowerCase()
  const modelSpec = params.modelSpec || (explicitKind === 'bot'
    ? BOT_MODEL_SPEC
    : resolveLaunchSpec(params.model, config, modelKwargs(params)))
  const requestedKind = explicitKind || modelSpec.harness
  const adapter = ADAPTERS[requestedKind]
  if (!adapter) throw new SpawnError('launch-failed', `unsupported harness: ${requestedKind}`)
  applyNormalizedOptions(params, modelSpec)
  const modelResolved = resolveLaunchModel(adapter, params.model, config, { modelSpec, requestedKind })
  const model = modelResolved.model
  const requestedTmuxSession = params.tmuxSession || params.tmux_session || mintSessionName(name, params.mintId)
  const tmuxSession = params.exactTmuxSession
    ? requestedTmuxSession
    : await (params._deps?.uniqueSessionName || uniqueSessionName)(requestedTmuxSession, { tmuxSocket: params.tmuxSocket })
  const recordPreSpawn = params._deps?.recordPreSpawnSession || params.recordPreSpawnSession
  if (typeof recordPreSpawn !== 'function') throw new Error('launchMintProcess requires recordPreSpawnSession (F2 record-at-creation)')
  const dnsAlias = await (params._deps?.resolveDnsAlias || resolveDnsAlias)(api)
  const launchPolicy = resolveLaunchPolicy({
    permissionGrant: params.permissionGrant,
    permissionSet: params.permissionSet,
    harness: requestedKind,
    model,
    cwd,
    config,
    permissionMode: params.permissionMode,
    mode: params.mode,
    explicitPermissionRequest: params.explicitPermissionRequest,
    acknowledgeNoSecurity: !!params.acknowledgeNoSecurity,
    harnessOptions: modelResolved.spec?.harnessOptions || null,
  })
  assertClaudeCenterModel({ center: params.claudeCenter, kind: requestedKind, model, harnessOptions: launchPolicy.harnessOptions, accounts: config?.accounts })
  const resumeId = params.resumeId || params.sessionId || params.session_id || null
  // A resume re-presents an already-observed id — unless the caller is
  // resuming a provisional one (a wake of a never-joined mint, whose only
  // session is the launch emission). The result keeps the provenance:
  // `session_id` is observed-only; the emission goes under
  // `provisional_session_id`. Default true: caller-provided ids predate the
  // distinction and keep their old meaning.
  const resumeObserved = resumeId ? params.resumeIdObserved !== false : false
  const freshSessionId = requestedKind === 'claude' && !resumeId
    ? (params._deps?.randomUUID || randomUUID)()
    : null
  // A claude resume launches where its session lives, not where the current
  // config points: pre-changeover sessions sit under the default base while
  // the project now configures a lane bundle, and launching under the wrong
  // base replays "No conversation found" for a session that exists. The
  // override below touches only the config-dir isolation (what spawnEnv reads
  // off agentConfigDir); model, permissions, and harness options stay from the
  // real config. A resume under a non-configured base is a substitution the
  // caller must announce, so the result carries both bases.
  let sessionBase = null
  let sessionBaseConfigured = null
  let launchConfig = config
  let pendingSessionMove = null
  let movedSessionPath = null
  if (requestedKind === 'claude' && resumeId) {
    sessionBaseConfigured = claudeProjectsBaseForConfig(config || {})
    const resolved = (params._deps?.resolveClaudeSessionBase || resolveClaudeSessionBase)(resumeId, {
      configuredAgentConfigDir: typeof config?.agentConfigDir === 'string' ? config.agentConfigDir : null,
      accounts: config?.accounts,
    })
    sessionBase = resolved?.found || null
    if (!sessionBase) {
      const searched = (resolved?.searched || []).join(', ') || '(no base searched)'
      const error = new SpawnError(
        'stale-session',
        `cannot resume ${name}: session ${resumeId} is in no config base (searched ${searched})`,
        { session_id: resumeId, searched_bases: resolved?.searched || [] },
      )
      error.permanent = true
      throw error
    }
    // An agent minted with no lane has its session in the default tree, which
    // belongs to no account. Placing it on an account moves the session into
    // that account's copy of the project's lane (task fleet:8488-mx4y3fca), so
    // the conversation resumes there and bills to that account.
    if (sessionBase.kind === 'default' && params.claudeCenter !== undefined) {
      const projectLane = (typeof config?.agentConfigDir === 'string' && config.agentConfigDir) || params.projectAgentConfigDir || null
      const laneDir = claudeAccountLaneDir(projectLane, { center: params.claudeCenter, accounts: config?.accounts })
      if (!laneDir) {
        const error = new SpawnError(
          'launch-failed',
          `cannot place ${name} on Claude account '${params.claudeCenter}': its session ${resumeId} is in the default tree `
          + `(${sessionBase.sessionPath}), and ${projectLane ? `the project's lane ${projectLane} is under no declared account` : `neither its launch config nor ${cwd}'s .tlda-daemon.yaml names a lane (agentConfigDir)`} to move it into`,
          { session_id: resumeId, session_path: sessionBase.sessionPath },
        )
        error.permanent = true
        throw error
      }
      pendingSessionMove = { from: sessionBase.sessionPath, laneDir }
    } else if (sessionBase.projectsBase !== sessionBaseConfigured) {
      launchConfig = { ...config, agentConfigDir: sessionBase.agentConfigDir }
    }
  }
  const botScript = params.botScript || params.bot_script || params.script || declaredLaunch?.botScript || null
  const botPidFile = params.botPidFile || params.bot_pid_file || declaredLaunch?.botPidFile || null
  const botHeartbeatFile = params.botHeartbeatFile || params.bot_heartbeat_file || declaredLaunch?.botHeartbeatFile || null
  const daemonKey = params.machineId && params.activeEnvName ? `${params.machineId}:${params.activeEnvName}` : null
  if (resumeId) {
    await assertSessionNotAlreadyRunning({
      name,
      harness: requestedKind,
      sessionId: resumeId,
      mintId,
      fleetId,
      envName: params.activeEnvName || activeEnvName(config) || null,
      daemonKey,
      botScript,
      botPidFile,
      botHeartbeatFile,
      deps: params._deps,
    })
  }
  // After the running-session check, so a live conversation is never moved.
  if (pendingSessionMove) {
    const { from, laneDir } = pendingSessionMove
    const projectsBase = claudeProjectsBaseForConfig({ agentConfigDir: laneDir })
    movedSessionPath = moveClaudeSession(from, resumeId, projectsBase)
    sessionBase = { kind: 'bundle', name: path.basename(laneDir), agentConfigDir: laneDir, projectsBase, sessionPath: movedSessionPath }
    launchConfig = { ...config, agentConfigDir: laneDir }
  }
  // F2 record-at-creation: the session name is final here and nothing has
  // spawned yet — record it in the mint row now, so a later bind failure can
  // never lose the process record. The recorder is required, never skipped:
  // mint-core binds it to its own store; tests stub it via _deps. A record
  // failure throws before any session exists — a clean launch failure,
  // never an orphan.
  await recordPreSpawn({
    tmuxSession,
    daemonKey,
  })
  const { cmd, sendKeys, cleanupCommand } = await buildCommand({
    requestedKind,
    adapter,
    fleetId,
    localAgentId: mintId,
    tmuxSession,
    model,
    modelProvider: modelResolved.provider,
    name,
    cwd,
    effort: params.effort,
    permissionMode: launchPolicy.permissionMode,
    permissionGrant: launchPolicy.permissionGrant,
    api,
    dnsAlias,
    resumeId,
    freshSessionId,
    // A resumed Claude is given no prompt: on the command line it would run
    // before the tlda MCP is up. Its MCP logs in when it starts and announces
    // the unread mail once Claude has listed its tools, and that notice starts
    // the first turn (mcp-server/fleet-tools.mjs noteClientListedTools).
    includePrompt: !(requestedKind === 'claude' && resumeId),
    leasePolicy: launchPolicy.leasePolicy,
    enforceFence: !!params.enforceFence,
    harnessOptions: launchPolicy.harnessOptions,
    config: launchConfig,
    env: spawnEnv(params, launchConfig, requestedKind, { resume: !!resumeId }),
    // Same rule as the wake path below: the caller wins field by field, and the
    // declaration supplies what it did not say. A fresh mint that passes a script
    // and no env used to reach the bot with neither.
    botScript: params.botScript || params.bot_script || params.script || declaredLaunch?.botScript || null,
    botName: params.botName || params.bot_name || declaredLaunch?.botName || null,
    botPidFile: params.botPidFile || params.bot_pid_file || declaredLaunch?.botPidFile || null,
    botHeartbeatFile: params.botHeartbeatFile || params.bot_heartbeat_file || declaredLaunch?.botHeartbeatFile || null,
    botWaitChannel: params.botWaitChannel || params.bot_wait_channel || declaredLaunch?.botWaitChannel || null,
    botEnv: params.botEnv || params.bot_env || declaredLaunch?.botEnv || null,
  })
  const launched = await spawnPreparedCommand(params, params._deps?.spawnTmux || spawnTmux, cleanupCommand,
    tmuxSession,
    cwd,
    cmd,
    {
      autoDismiss: requestedKind === 'claude',
      sendKeys,
      tmuxSocket: params.tmuxSocket,
      crashLogPath: params.crashLogPath,
    },
  )
  if (!launched) {
    throw new SpawnError(
      'launch-failed',
      await declinedLaunchMessage(tmuxSession, params),
      { tmuxSession },
    )
  }
  if (requestedKind === 'codex') {
    const kickoffReport = {}
    const delivered = await (params._deps?.injectCodexPrompt || injectCodexPrompt)(
      tmuxSession,
      codex.kickoffPrompt(name),
      { tmuxSocket: params.tmuxSocket, report: kickoffReport },
    )
    await stopUndeliveredMint(() => assertCodexKickoffDelivered(delivered, tmuxSession, {
      crashLogPath: params.kickoffLogPath || params.crashLogPath,
      detail: { name, mint_id: mintId, fleet_id: fleetId, path: 'mint', stage: kickoffReport.stage || null,
        elapsedMs: kickoffReport.elapsedMs ?? null, paneTail: kickoffReport.pane || null },
    }), { tmuxSession, resumeId, params })
  }
  if (requestedKind === 'agy') {
    const kickoffReport = {}
    const delivered = await (params._deps?.rendezvousAgyKickoff || rendezvousAgyKickoff)(
      tmuxSession,
      { tmuxSocket: params.tmuxSocket, report: kickoffReport },
    )
    await stopUndeliveredMint(() => assertAgyKickoffDelivered(delivered, tmuxSession, {
      crashLogPath: params.kickoffLogPath || params.crashLogPath,
      detail: { name, mint_id: mintId, fleet_id: fleetId, path: 'mint', stage: kickoffReport.stage || null, paneTail: kickoffReport.pane || null },
    }), { tmuxSession, resumeId, params })
  }
  return {
    mint_id: mintId,
    fleet_id: fleetId,
    name,
    tmux_session: tmuxSession,
    cwd,
    harness: requestedKind,
    model,
    // Bots keep the mint as the session: their identity is the mint by
    // design, not a transcript to be observed. Everything else splits
    // provenance — observed under `session_id`, emission under
    // `provisional_session_id` — so the join gate never reads the emission.
    session_id: requestedKind === 'bot' ? (resumeId || mintId) : (resumeObserved ? resumeId : null),
    ...(requestedKind !== 'bot' && !resumeObserved && (resumeId || freshSessionId)
      ? { provisional_session_id: resumeId || freshSessionId }
      : {}),
    ...(sessionBase ? {
      session_base: sessionBase.projectsBase,
      session_base_kind: sessionBase.kind,
      session_base_name: sessionBase.name,
      session_base_configured: sessionBaseConfigured,
      session_base_mismatch: sessionBase.projectsBase !== sessionBaseConfigured,
    } : {}),
    // Where the resumed session actually is, recorded as the mint's
    // session_path and bound into the permission ledger, so neither keeps a
    // path the session has left (a seat move, or a session found in another
    // base than the mint row says).
    ...(sessionBase?.sessionPath ? { session_path: sessionBase.sessionPath } : {}),
    ...(movedSessionPath ? { session_moved_from: pendingSessionMove.from } : {}),
    permission_grant: launchPolicy.permissionGrant,
    permission_set: launchPolicy.permissionSet,
    machine_id: params.machineId || null,
    env_name: params.activeEnvName || null,
    daemon_key: params.machineId && params.activeEnvName
      ? `${params.machineId}:${params.activeEnvName}`
      : null,
    alive: true,
  }
}

async function spawnFresh(params) {
  const { requestedKind, adapter, modelSpec } = params
  const deps = params._deps || {}
  const api = (deps.resolveApi || resolveApi)()
  const librarian = deps.createLibrarian
    ? deps.createLibrarian({ loginDeadlineMs: params.loginDeadlineMs || 60_000 })
    : new SpawnLibrarian({ loginDeadlineMs: params.loginDeadlineMs || 60_000 })
  const name = params.name || `agent-${Date.now().toString(36).slice(-4)}`
  let fleetId = params.agentId || params.agent_id || null
  const ownedLocalLedger = params.localAgentLedger ? null : createLocalAgentLedger(params.localAgentLedgerPath)
  const localAgentLedger = params.localAgentLedger || ownedLocalLedger
  const existingBoundLocal = fleetId ? localAgentLedger.get(fleetId) : null
  const localAgentId = params.localAgentId || params.local_agent_id || existingBoundLocal?.localAgentId || newLocalAgentId()
  const cwd = resolveSpawnCwd(params.cwd)
  let tmuxSession = null
  let model = null
  let shellRegistered = false
  let registrationDeferred = false
  let runtimeLaunched = false
  try {
    const config = params.config ?? withDaemonModelAliases({}, readDaemonConfigForCwd(cwd))
    tmuxSession = await (deps.uniqueSessionName || uniqueSessionName)(`fleet-${sanitizeSessionName(name)}`, { tmuxSocket: params.tmuxSocket })
    const modelResolved = resolveLaunchModel(adapter, params.model, config, { modelSpec, requestedKind })
    model = modelResolved.model
    const dnsAlias = await (deps.resolveDnsAlias || resolveDnsAlias)(api)
    const configuredHarnessOptions = modelResolved.spec?.harnessOptions || null
    const launchPolicy = resolveLaunchPolicy({
      permissionGrant: params.permissionGrant,
      permissionSet: params.permissionSet,
      harness: requestedKind,
      model,
      cwd,
      config,
      permissionMode: params.permissionMode,
      mode: params.mode,
      explicitPermissionRequest: params.explicitPermissionRequest,
      acknowledgeNoSecurity: !!params.acknowledgeNoSecurity,
      harnessOptions: configuredHarnessOptions,
    })
    traceSpawnDecision('policy', {
      name,
      fleetId,
      requestedKind,
      model,
      modelProvider: modelResolved.provider,
      cwd,
      permissionRequest: params.permissionRequest || null,
      permissionGrant: params.permissionGrant || null,
      explicitPermissionRequest: !!params.explicitPermissionRequest,
      permissionMode: launchPolicy.permissionMode,
      hasLeasePolicy: !!launchPolicy.leasePolicy,
      hasHarnessControls: !!launchPolicy.launchSecurity?.hasHarnessControls,
      acknowledgedNoSecurity: !!launchPolicy.launchSecurity?.acknowledgedNoSecurity,
      harnessRequiredFlags: launchPolicy.harnessOptions?.required || [],
      harnessPreferenceFlags: launchPolicy.harnessOptions?.preferences || [],
      leaseWriteRoots: launchPolicy.leasePolicy?.write_roots || [],
      permissionGrant: launchPolicy.permissionGrant || null,
    })
    localAgentLedger.create({
      localAgentId,
      serverAgentId: fleetId,
      friendlyName: name,
      harness: requestedKind,
      model,
      tmuxName: tmuxSession,
      cwd,
      permissionGrant: params.permissionGrant,
    })
    emitLifecycle(params, 'local-mint', {
      local_agent_id: localAgentId,
      fleet_id: fleetId || null,
      name,
      tmux_session: tmuxSession,
      cwd,
      harness: requestedKind,
      model,
    })
    const serverRegistrationPromise = (async () => {
          const serverUp = await (deps.ensureServer || ensureServer)({ api })
          await (deps.checkFreshNameAvailable || checkFreshNameAvailable)(name, { api, serverUp, excludeId: fleetId })
          const reserve = fleetId
            ? await (deps.wsReserveShell || wsReserveShell)({
                fleetId,
                localAgentId,
                name,
                tmuxSession,
                cwd,
                model,
                effort: params.effort,
                kind: requestedKind,
                metadata: { ...permissionMetadata(launchPolicy.permissionGrant, launchPolicy.leasePolicy), ...spawnOptionMetadata(params, modelSpec) },
                machineId: params.machineId,
                api,
                ...shellReservationOptions(params),
              })
            : await (deps.wsMintShell || wsMintShell)({
                localAgentId,
                name,
                tmuxSession,
                cwd,
                model,
                effort: params.effort,
                kind: requestedKind,
                metadata: { ...permissionMetadata(launchPolicy.permissionGrant, launchPolicy.leasePolicy), ...spawnOptionMetadata(params, modelSpec) },
                machineId: params.machineId,
                api,
                ...shellReservationOptions(params),
              })
          return { reserve, serverUp }
        })()
          .then(registration => registration)
          .catch(error => ({ error: error?.message || String(error) }))
    const freshSessionId = requestedKind === 'claude' ? (deps.randomUUID || randomUUID)() : null
    const { cmd, sendKeys, commandTrace, cleanupCommand } = await buildCommand({
      requestedKind,
      adapter,
      fleetId,
      localAgentId,
      tmuxSession,
      model,
      modelProvider: modelResolved.provider,
      name,
      cwd,
      effort: params.effort,
      permissionMode: launchPolicy.permissionMode,
      permissionGrant: launchPolicy.permissionGrant,
      api,
      dnsAlias,
      freshSessionId,
      leasePolicy: launchPolicy.leasePolicy,
      enforceFence: !!params.enforceFence,
      harnessOptions: launchPolicy.harnessOptions,
      config,
      env: spawnEnv(params, config, requestedKind),
    })
    traceSpawnDecision('command', {
      name,
      fleetId,
      requestedKind,
      model,
      modelProvider: modelResolved.provider,
      cwd,
      tmuxSession,
      modeAtLaunch: commandTrace.modeAtLaunch,
      hasLeasePolicy: commandTrace.hasLeasePolicy,
      wrappedByFence: commandTrace.wrappedByFence,
      commandContainsFence: commandTrace.commandContainsFence,
      commandContainsCodexYolo: commandTrace.commandContainsCodexYolo,
      commandContainsDangerSandbox: commandTrace.commandContainsDangerSandbox,
      harnessOptions: commandTrace.harnessOptions,
      projection: commandTrace.projection,
      cmd,
    })
    const launched = await spawnPreparedCommand(params, deps.spawnTmux || spawnTmux, cleanupCommand, tmuxSession, cwd, cmd, { autoDismiss: requestedKind === 'claude', sendKeys, tmuxSocket: params.tmuxSocket, crashLogPath: params.crashLogPath })
    if (!launched) {
      librarian.failPending(fleetId, 'launch-failed')
      throw new SpawnError('launch-failed', await declinedLaunchMessage(tmuxSession, params), { tmuxSession })
    }
    runtimeLaunched = true
    emitLifecycle(params, 'local-launch', {
      local_agent_id: localAgentId,
      fleet_id: fleetId || null,
      name,
      tmux_session: tmuxSession,
      cwd,
      harness: requestedKind,
      model,
    })
    const registration = await serverRegistrationPromise
    if (registration?.error) {
      registrationDeferred = true
      emitLifecycle(params, 'server-registration-deferred', {
        local_agent_id: localAgentId,
        fleet_id: fleetId || null,
        name,
        tmux_session: tmuxSession,
        cwd,
        harness: requestedKind,
        model,
        reason: registration.error,
      })
      traceSpawnDecision('registration-deferred', {
        name,
        localAgentId,
        tmuxSession,
        requestedKind,
        model,
        reason: registration.error,
      })
    } else if (registration?.reserve) {
      const reserve = registration.reserve
      fleetId = fleetId || reserve?.server_agent_id || reserve?.agent?.id || null
      if (!fleetId) throw new Error('server mint returned no server agent id')
      localAgentLedger.bind(localAgentId, fleetId, { friendlyName: reserve?.assigned_name || name })
      shellRegistered = true
      emitLifecycle(params, 'server-registration-joined', {
        local_agent_id: localAgentId,
        fleet_id: fleetId,
        name: reserve?.assigned_name || name,
        tmux_session: tmuxSession,
        cwd,
        harness: requestedKind,
        model,
      })
      librarian.observeLiveness({
        type: 'agent-liveness',
        agent_id: fleetId,
        tmux_session: tmuxSession,
        state: 'spawning',
        ts: new Date().toISOString(),
      })
    }
    const launchedRoute = { localAgentId, fleetId, tmuxSession, harness: requestedKind, model, resumeId: freshSessionId }
    let identityResolutionPromise
    try {
      // Post-launch identity discovery, for harnesses whose session id is not
      // knowable until the process is running. Two derived conditions, never a
      // harness name:
      //
      //   we minted no id for it  -- `freshSessionId` is claude's, handed to
      //                              the CLI as --session-id, so claude's
      //                              identity is settled before it starts
      //   its adapter resolves one -- `liveIdentityResolverMap`, the same
      //                              derivation `agent-launch.mjs` uses
      //
      // This site read `requestedKind === 'codex'`, which excluded muse: its
      // session was never resolved, so `facts.sessionId` stayed null, so
      // mint-core returned early and the binding never wrote `daemonKey`. Six
      // other harness-name gates had already been derived away; this is the one
      // that decides whether they ever run.
      //
      // IT FAILED INVISIBLY, and that is the part to remember. "Never called"
      // and "called and returned null" are indistinguishable from outside --
      // no exception, no warning, an empty result either way. What separated
      // them was ELAPSED TIME: a muse mint returning in 6.7s against a 20s
      // poll deadline had not called the resolver at all.
      const wantsDiscovery = identityIsDiscoveredAfterLaunch({
        requestedKind,
        freshSessionId,
        resolvers: (deps.liveIdentityResolverMap || liveIdentityResolverMap)(),
      })
      identityResolutionPromise = wantsDiscovery && registration?.serverUp && params.startFreshIdentityPolling
        ? Promise.resolve(params.startFreshIdentityPolling(launchedRoute))
        : Promise.resolve(null)
    } catch (error) {
      identityResolutionPromise = Promise.reject(error)
    }
    let promptDeliveryPromise
    try {
      promptDeliveryPromise = requestedKind === 'codex'
        ? Promise.resolve((deps.injectCodexPrompt || injectCodexPrompt)(tmuxSession, codex.kickoffPrompt(name), { tmuxSocket: params.tmuxSocket }))
        : requestedKind === 'agy'
          ? Promise.resolve((deps.rendezvousAgyKickoff || rendezvousAgyKickoff)(tmuxSession, { tmuxSocket: params.tmuxSocket }))
          : Promise.resolve(true)
    } catch (error) {
      promptDeliveryPromise = Promise.reject(error)
    }
    const [identityOutcome, promptOutcome] = await Promise.allSettled([identityResolutionPromise, promptDeliveryPromise])
    const identityResolution = identityOutcome.status === 'fulfilled'
      ? identityOutcome.value
      : { identity: null, diagnostics: { failureStage: 'poll-error' } }
    const promptDelivery = promptOutcome.status === 'fulfilled' && promptOutcome.value
      ? null
      : { ok: false, reason: 'unverified' }
    emitLifecycle(params, 'terminal-command', {
      ok: !promptDelivery,
      local_agent_id: localAgentId,
      fleet_id: fleetId || null,
      name,
      tmux_session: tmuxSession,
      cwd,
      harness: requestedKind,
      model,
      reason: promptDelivery?.reason || null,
    })
    if (registrationDeferred) {
      traceSpawnDecision('registration-skipped', {
        name,
        localAgentId,
        tmuxSession,
        requestedKind,
        model,
        reason: 'server registration branch failed after local launch',
      })
      return { ok: true, localAgentId, fleetId: fleetId || null, tmuxSession, harness: requestedKind, model, registrationDeferred: true, ...(promptDelivery ? { promptDelivery } : {}), ...lifecycleOutcome(params) }
    }
    return { ok: true, pending: true, ...launchedRoute, ...(identityResolution ? { identityResolution } : {}), ...(promptDelivery ? { promptDelivery } : {}), ...lifecycleOutcome(params) }
  } catch (e) {
    const err = toSpawnError(e, e?.message?.includes('not available') ? 'name-bounced' : 'launch-failed', { fleetId, tmuxSession, model })
    librarian.failPending(fleetId || localAgentId, err.reason || 'launch-failed')
    let terminated = !runtimeLaunched
    if (runtimeLaunched) {
      try {
        terminated = await (deps.terminateTmuxSession || terminateTmuxSession)(tmuxSession, { tmuxSocket: params.tmuxSocket })
      } catch {
        terminated = false
      }
    }
    if (terminated) localAgentLedger.markDead(localAgentId)
    else err.detail = { ...(err.detail || {}), ownershipRetained: true, fleetId, tmuxSession }
    if (terminated && shellRegistered) {
      try {
        await (deps.markAgentDead || markAgentDead)(fleetId, { api })
      } catch (markErr) {
        err.detail = { ...(err.detail || {}), markDeadError: markErr?.message || String(markErr) }
      }
    }
    throw err
  } finally {
    ownedLocalLedger?.close()
  }
}

function defaultMintStorePath() {
  const configDir = process.env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda')
  return path.join(configDir, 'daemon-mints.sqlite')
}

// The being `tlda doctor yolo --name <name>` already made in this environment,
// or null. Name lookups in the mint ledger are environment-local, which is the
// same namespace rule the fleet uses: two environments may each have a `chief`
// and they are different agents.
function existingDoctorYoloMint(mintStorePath, name, envName) {
  if (!name || !envName) return null
  const store = new MintStore(mintStorePath, { defaultEnvName: envName })
  try {
    return store.getByFriendlyName(name, envName)
  } catch {
    return null
  } finally {
    store.close()
  }
}

function recordDoctorYoloMintFacts({
  mintStorePath,
  localAgentId,
  fleetId,
  friendlyName,
  name,
  tmuxSession,
  cwd,
  harness,
  model,
  envName = null,
  metadata = {},
}) {
  const store = new MintStore(mintStorePath || defaultMintStorePath(), { defaultEnvName: activeEnvName() })
  try {
    store.ensure(localAgentId)
    // `env_name` is the column `getByFriendlyName` filters on, and a mint the
    // daemon made always sets it (mint-core does the same line). This path
    // recorded the environment in `metadata` only, so every doctor yolo mint
    // was a row that existed and could not be looked up by name: `tlda agent
    // wake <name>` answered "no local mint recorded" for an agent whose record
    // was sitting right there, joined, with a fleet id.
    const env = envName || metadata?.envName || activeEnvName()
    if (env) store.setFact(localAgentId, 'env_name', env)
    if (fleetId) store.setFact(localAgentId, 'fleet_id', fleetId)
    if (friendlyName || name) store.setFact(localAgentId, 'friendly_name', friendlyName || name)
    store.setFact(localAgentId, 'metadata', metadata)
    store.updateLaunchRecipe(localAgentId, { kind: harness, model, cwd, name })
    store.updateProcessState(localAgentId, {
      fleet_id: fleetId || null,
      local_agent_id: localAgentId,
      name,
      harness,
      model,
      tmux_session: tmuxSession,
      cwd,
      permission_grant: 'doctor-yolo',
    })
    if (fleetId) store.markJoined(localAgentId)
  } finally {
    store.close()
  }
}

async function spawnRespawn(params) {
  const deps = params._deps || {}
  const api = (deps.resolveApi || resolveApi)()
  const name = params.name || params.agentId || params.agent_id
  const fleetId = params.agentId || params.agent_id || (String(name || '').startsWith('fleet:') ? name : null)
  if (!fleetId) throw new SpawnError('launch-failed', 'wake requires literal fleet_id', { name })
  const facts = resolveMintFacts(params.mintStorePath || defaultMintStorePath(), fleetId, { envName: activeEnvName() })
  if (!facts) {
    throw new SpawnError('launch-failed', `Cannot wake ${fleetId}: no daemon mint facts`, { fleetId })
  }
  const localProcess = facts.processState || {}
  const localConversation = {
    harness: localProcess.harness || facts.launchRecipe?.kind || null,
    model: localProcess.model || facts.launchRecipe?.model || null,
    // The session id is the mint record's, written from the login marker. It was
    // read off this object before it was ever put on it, so wake fell through to
    // the permission ledger and resumed whatever that happened to hold. Observed
    // first, provisional second: a wake of a never-joined mint has only the
    // launch emission, and that is the resume candidate — this is a lookup
    // hint, not an observation, so the fallback is legitimate here.
    sessionId: facts.sessionId || facts.provisionalSessionId || null,
  }
  const recipeCwd = localProcess.cwd || facts.launchRecipe?.cwd || null
  if (!recipeCwd) {
    throw new SpawnError('launch-failed', `Cannot wake ${fleetId}: mint facts have no cwd`, { fleetId, mintId: facts.mintId })
  }
  const permissionRow = params.permissionLedger?.get?.(fleetId) || null
  const friendlyName = facts.friendlyName || fleetId
  const cwd = resolveSpawnCwd(recipeCwd)
  const meta = {
    kind: localConversation.harness || permissionRow?.sessionKind || null,
    model: localConversation.model || permissionRow?.model || null,
    permissionGrant: params.permissionGrant || localProcess.permission_grant || permissionRow?.permissionGrant || null,
    permissionSet: params.permissionSet || permissionRow?.permissionSet || null,
    effort: params.effort || null,
  }
  const config = params.config ?? withDaemonModelAliases({}, readDaemonConfigForCwd(cwd))
  const rawModel = modelForRespawn(params, meta, config)
  const modelSpec = resolveLaunchSpec(rawModel, config, modelKwargs(params, meta.effort ? { effort: params.effort || meta.effort } : {}))
  applyNormalizedOptions(params, modelSpec)
  const requestedKind = modelSpec.harness
  const adapter = ADAPTERS[requestedKind]
  if (!adapter) throw new SpawnError('launch-failed', `unknown spawn harness: ${requestedKind}`, { kind: requestedKind })
  const modelResolved = resolveLaunchModel(adapter, rawModel, config, { modelSpec, requestedKind })
  const model = modelResolved.model
  const tmuxSession = localProcess.tmuxName || mintSessionName(friendlyName, facts.mintId)
  const agent = {
    id: fleetId,
    friendly_name: friendlyName,
    name: friendlyName,
    cwd,
    tmux_session: tmuxSession,
    session_id: localConversation.sessionId || permissionRow?.sessionId || params.sessionId || params.session_id || null,
    session_kind: requestedKind,
    metadata: {
      kind: requestedKind,
      model: rawModel,
      permissionGrant: meta.permissionGrant,
    },
  }
  // Wake is non-destructive. Permission changes do not authorize replacing a
  // live runtime: callers must use a separately named destructive operation
  // for that. A wake either keeps the live runtime or starts the exact durable
  // session in an empty tmux seat; generic launch has no replacement capability.
  const explicitRelaunch = !!(
    params.explicitPermissionRequest ||
    params.permissionRequest
  )
  const readRuntimeState = () => deps.sessionRuntimeState
    ? deps.sessionRuntimeState(tmuxSession, { tmuxSocket: params.tmuxSocket })
    : deps.sessionHasRuntime
      ? deps.sessionHasRuntime(tmuxSession, { tmuxSocket: params.tmuxSocket })
        .then(runtime => ({ runtime, mcp: true }))
      : sessionRuntimeState(tmuxSession, { tmuxSocket: params.tmuxSocket })
  // A live runtime is not a started agent. Wake used to return `alreadyAlive`
  // on the strength of the process existing, which is precisely the report that
  // stops people looking: an agent whose kickoff is parked unsent in its
  // composer has a live process, a live tmux session, and has never produced a
  // turn. So before claiming the agent is already awake, look at the composer --
  // and if our own kickoff is sitting in it, press Enter, because that is the
  // whole remedy and there is nothing for a human to decide. A Claude is never
  // typed a kickoff (its first turn comes from its channel), so its adapter has
  // none and nothing is sent to it.
  const recoverParkedKickoff = async () => {
    const adapterForKind = ADAPTERS[requestedKind]
    const kickoff = adapterForKind?.kickoffPrompt?.(friendlyName)
    if (!kickoff) return null
    try {
      return await (deps.submitParkedKickoff || submitParkedKickoff)(
        tmuxSession,
        requestedKind,
        kickoff,
        { tmuxSocket: params.tmuxSocket },
      )
    } catch {
      // A failed look is not evidence the agent is fine; it is the absence of
      // evidence, and the caller reports it as such rather than as health.
      return null
    }
  }
  const liveRuntimeResult = async runtimeState => {
    if (explicitRelaunch) {
      throw new SpawnError(
        'launch-failed',
        `Wake refused for ${friendlyName} (${fleetId}): permission changes cannot replace a live agent.`,
        { fleetId, tmuxSession },
      )
    }
    if (requestedKind === 'codex' && !runtimeState.mcp) {
      return {
        ok: true,
        pending: true,
        runtimePresent: true,
        reason: 'mcp-not-ready',
        fleetId,
        tmuxSession,
        harness: requestedKind,
        model,
      }
    }
    const composer = await recoverParkedKickoff()
    if (composer?.parked) {
      // Recorded whether or not it worked. An auto-repair that fires constantly
      // is a defect hiding behind a fix, and nothing can see that without a
      // count of how often the repair was needed.
      emitLifecycle(params, 'terminal-command', {
        ok: !!composer.submitted,
        fleet_id: fleetId,
        name: friendlyName,
        tmux_session: tmuxSession,
        cwd,
        harness: requestedKind,
        model,
        // Named separately because the next action differs: a resubmit needs
        // nothing, an unsubmitted one is a bug in the recovery, and a dialog is
        // a question only a person may answer.
        reason: composer.submitted
          ? 'kickoff-parked-resubmitted'
          : composer.blockedByDialog
            ? 'kickoff-parked-behind-dialog'
            : 'kickoff-parked-unsubmitted',
      })
    }
    return {
      ok: true,
      fleetId,
      tmuxSession,
      harness: requestedKind,
      model,
      alreadyAlive: true,
      ...(composer ? { composer } : {}),
    }
  }
  const runtimeState = await readRuntimeState()
  if (runtimeState.runtime) return await liveRuntimeResult(runtimeState)
  let handle = null
  const identityOptions = {
    identityConfigDir: params.identityConfigDir,
    identityFilePath: params.identityFilePath,
    projectsBase: params.claudeProjectsBase,
    sessionsBase: params.codexSessionsBase,
  }
  if (requestedKind === 'claude') {
    handle = findClaudeSession(agent, {
      ...identityOptions,
      sessionOverride: params.sessionId || params.session_id,
      accounts: config?.accounts,
    })
  } else if (requestedKind === 'codex') {
    const resolved = await (deps.resolveCodexResumeHandle || resolveCodexResumeHandle)(agent, {
      ...identityOptions,
      permissionLedger: params.permissionLedger,
      permissionLedgerPath: params.permissionLedgerPath,
    })
    if (resolved?.ok) {
      handle = {
        kind: 'codex',
        rolloutId: resolved.resumeId,
        jsonlPath: resolved.jsonlPath,
        cwd: resolved.cwd,
        source: resolved.source,
      }
    } else if (resolved?.code === 'identity-ingestion-pending') {
      throw new SpawnError(
        'identity-ingestion-pending',
        `Cannot respawn ${friendlyName} (${fleetId}) yet: Codex session identity ingestion has not reached the daemon index. Retry once ingestion is caught up.`,
        { fleetId, kind: requestedKind, retry_after_ms: resolved.retry_after_ms || 1000, resolution: resolved },
      )
    } else {
      const message = resolved?.message || resolved?.detail?.message
      throw new SpawnError(
        'launch-failed',
        message || `Session resolution failed for ${friendlyName} (${fleetId}): could not locate the existing codex rollout. This is a session-tracking fault in the resolver, not a lost session.`,
        { fleetId, kind: requestedKind, resolution: resolved || null },
      )
    }
  }
  if (!handle && (requestedKind === 'claude' || requestedKind === 'codex')) {
    if (!isRespawnIdentityCaughtUp(identityOptions)) {
      throw new SpawnError(
        'identity-ingestion-pending',
        `Cannot respawn ${friendlyName} (${fleetId}) yet: JSONL identity ingestion has not reached EOF. Retry once ingestion is caught up.`,
        { fleetId, kind: requestedKind, retry_after_ms: 1000 },
      )
    }
    throw new SpawnError('launch-failed', `Session resolution failed for ${friendlyName} (${fleetId}): could not locate the existing ${requestedKind} rollout. This is a session-tracking fault in the resolver, not a lost session.`, { fleetId })
  }
  const resumeId = adapter.resumeId?.(handle)
  if (requestedKind === 'claude' && resumeId) stripSyntheticTail(resumeId)
  // An explicit caller wins field by field, not all at once. The bot manager
  // passes these on a fresh mint, before any declaration lookup is needed — but a
  // caller that supplies only some of them must not take the rest away with it.
  //
  // On 2026-09-12 something launched `dev` with `botScript` and no `botEnv`, so
  // the declaration was never consulted and the process came up without the
  // `TLDA_DEV_BOT_DISABLED_CHECKS` that `bots.yaml` gives it. All seven checks
  // switched off there ran — three of them the probe checks Skip ordered removed
  // on 2026-08-23 for minting a live agent per sweep — and the resulting 43,873
  // character failure summary is what got the bot renamed inert.
  //
  // A non-bot mint id still resolves to null, so a non-bot passes nothing,
  // exactly as before.
  const declaredLaunch = botLaunchFromDeclaration(facts.mintId, { repoRoot: repoRoot() })
  const explicitBotScript = params.botScript || params.bot_script
  const botLaunch = (explicitBotScript || declaredLaunch)
    ? {
      botScript: explicitBotScript || declaredLaunch?.botScript || null,
      botName: params.botName || params.bot_name || declaredLaunch?.botName || null,
      botPidFile: params.botPidFile || params.bot_pid_file || declaredLaunch?.botPidFile || null,
      botHeartbeatFile: params.botHeartbeatFile || params.bot_heartbeat_file || declaredLaunch?.botHeartbeatFile || null,
      botWaitChannel: params.botWaitChannel || params.bot_wait_channel || declaredLaunch?.botWaitChannel || null,
      botEnv: params.botEnv || params.bot_env || declaredLaunch?.botEnv || null,
    }
    : null
  const launchPolicy = resolveLaunchPolicy({
    permissionGrant: params.permissionGrant || meta.permissionGrant,
    permissionSet: params.permissionSet || meta.permissionSet,
    harness: requestedKind,
    model,
    cwd,
    config,
    permissionMode: params.permissionMode,
    mode: params.mode,
    explicitPermissionRequest: params.explicitPermissionRequest,
    acknowledgeNoSecurity: !!params.acknowledgeNoSecurity,
    harnessOptions: modelResolved.spec?.harnessOptions || null,
  })
  // A wake resumes where the session lives: when the found session sits in
  // the other center's tree, the launch config follows it (same rule as the
  // mint path's session-base override), so the resumed runtime reads the
  // tree that holds its transcript. spawnEnv selects the current billing account.
  let wakeConfig = config
  if (requestedKind === 'claude' && handle?.jsonlPath) {
    const sessionConfigDir = agentConfigDirForSessionPath(handle.jsonlPath)
    if (sessionConfigDir && sessionConfigDir !== config?.agentConfigDir) wakeConfig = { ...config, agentConfigDir: sessionConfigDir }
  }
  const respawnSessionId = resumeId || agent.session_id || null
  if (respawnSessionId) {
    await assertSessionNotAlreadyRunning({
      name: friendlyName,
      harness: requestedKind,
      sessionId: respawnSessionId,
      mintId: facts.mintId,
      fleetId,
      envName: facts.envName || activeEnvName(config) || null,
      daemonKey: localProcess.daemon_key || null,
      botScript: botLaunch?.botScript || null,
      botPidFile: botLaunch?.botPidFile || null,
      botHeartbeatFile: botLaunch?.botHeartbeatFile || null,
      deps,
    })
  }
  const { cmd, sendKeys, cleanupCommand } = await buildCommand({
    requestedKind,
    adapter,
    fleetId,
    tmuxSession,
    model,
    modelProvider: modelResolved.provider,
    name: friendlyName,
    cwd,
    effort: params.effort || meta.effort,
    permissionMode: launchPolicy.permissionMode,
    permissionGrant: launchPolicy.permissionGrant,
    api,
    dnsAlias: null,
    resumeId,
    includePrompt: !(requestedKind === 'claude' && resumeId),
    leasePolicy: launchPolicy.leasePolicy,
    enforceFence: !!params.enforceFence,
    harnessOptions: launchPolicy.harnessOptions,
    config: wakeConfig,
    env: spawnEnv(params, wakeConfig, requestedKind, { resume: !!resumeId }),
    // From `bots.yaml`, not from the mint's stored recipe. These six were the
    // bot recipe: a copy of the declaration taken at mint time and replayed on
    // every wake afterwards, free to drift the moment the file was edited.
    // Reading the declaration means a bot is woken as what it is declared to be
    // now. The mint id carries both halves of the lookup — `bot:<env>:<model>`
    // — so nothing had to be threaded through to get here.
    ...(botLaunch || {}),
  })
  const launched = await spawnPreparedCommand(params, deps.spawnTmux || spawnTmux, cleanupCommand, tmuxSession, cwd, cmd, { autoDismiss: requestedKind === 'claude', sendKeys, tmuxSocket: params.tmuxSocket, crashLogPath: params.crashLogPath })
  if (!launched) {
    const occupiedRuntimeState = await readRuntimeState()
    if (occupiedRuntimeState.runtime) return await liveRuntimeResult(occupiedRuntimeState)
    throw new SpawnError(
      'launch-failed',
      `Wake did not produce a live runtime for ${friendlyName} (${fleetId}): tmux session ${tmuxSession} exists but has no live runtime; wake declined to replace it.`,
      { fleetId, tmuxSession },
    )
  }
  if (requestedKind === 'codex') {
    const injected = await (deps.injectCodexPrompt || injectCodexPrompt)(tmuxSession, codex.kickoffPrompt(friendlyName), { tmuxSocket: params.tmuxSocket })
    if (!injected) {
      recordKickoffFailure(tmuxSession, params.crashLogPath, { name: friendlyName, fleet_id: fleetId, path: 'respawn' })
      throw new SpawnError('launch-failed', `codex prompt injection did not reach ${tmuxSession}`, { fleetId, tmuxSession })
    }
  }
  if (requestedKind === 'agy') {
    const kickoffReport = {}
    const injected = await (deps.rendezvousAgyKickoff || rendezvousAgyKickoff)(tmuxSession, { tmuxSocket: params.tmuxSocket, report: kickoffReport })
    if (!injected) {
      const detail = { name: friendlyName, fleet_id: fleetId, path: 'respawn', stage: kickoffReport.stage || null, paneTail: kickoffReport.pane || null }
      recordKickoffFailure(tmuxSession, params.crashLogPath, detail, 'agy-kickoff-not-delivered')
      throw new SpawnError('launch-failed', `agy kickoff rendezvous did not complete in ${tmuxSession}${detail.stage ? ` (stage: ${detail.stage})` : ''}`, { fleetId, tmuxSession, stage: detail.stage, paneTail: detail.paneTail })
    }
  }
  let reconciliation = null
  if (requestedKind === 'codex' && resumeId) {
    try {
      await (deps.ensureServer || ensureServer)({ api })
      await (deps.wsReserveShell || wsReserveShell)({
        fleetId,
        name: friendlyName,
        tmuxSession,
        cwd,
        model,
        effort: params.effort || meta.effort,
        kind: requestedKind,
        sessionId: resumeId,
        metadata: permissionMetadata(launchPolicy.permissionGrant, launchPolicy.leasePolicy),
        machineId: params.machineId,
        api,
        ...shellReservationOptions(params),
      })
      reconciliation = { ok: true }
    } catch (e) {
      reconciliation = { ok: false, deferred: true, error: e?.message || String(e) }
      traceSpawnDecision('wake-server-reconciliation-deferred', {
        fleetId,
        tmuxSession,
        reason: reconciliation.error,
      })
      emitLifecycle(params, 'server-reconciliation-deferred', {
        fleet_id: fleetId,
        tmux_session: tmuxSession,
        reason: reconciliation.error,
      })
    }
  }
  return { ok: true, fleetId, tmuxSession, harness: requestedKind, model, resumeId, ...(reconciliation ? { reconciliation } : {}), ...lifecycleOutcome(params) }
}

async function spawnRefresh(params) {
  const deps = params._deps || {}
  const api = resolveApi()
  await ensureServer({ api })
  const name = params.name || params.agentId || params.agent_id
  const agent = await findAgent(name, { api })
  if (!agent) throw new SpawnError('launch-failed', `No agent '${name}'. Use --fresh to create.`, { name })
  const meta = metadataOf(agent)
  const rawModel = params.model || meta.model
  const config = params.config ?? withDaemonModelAliases({}, readDaemonConfigForCwd(cwd))
  const modelSpec = resolveLaunchSpec(rawModel, config, modelKwargs(params, meta.effort ? { effort: params.effort || meta.effort } : {}))
  applyNormalizedOptions(params, modelSpec)
  const requestedKind = modelSpec.harness
  const adapter = ADAPTERS[requestedKind]
  if (!adapter) throw new SpawnError('launch-failed', `unknown spawn harness: ${requestedKind}`, { kind: requestedKind })
  const fleetId = agent.id
  const friendlyName = params.name && !params.name.startsWith('fleet:') ? params.name : (agent.friendly_name || agent.name || fleetId)
  const cwd = resolveSpawnCwd(params.cwd || agent.cwd || process.cwd())
  const modelResolved = resolveLaunchModel(adapter, rawModel, config, { modelSpec, requestedKind })
  const model = modelResolved.model
  const tmuxSession = agent.tmux_session || `fleet-${sanitizeSessionName(friendlyName)}`
  const dnsAlias = await (deps.resolveDnsAlias || resolveDnsAlias)(api)
  const launchPolicy = resolveLaunchPolicy({
    permissionGrant: params.permissionGrant || meta.permissionGrant,
    permissionSet: params.permissionSet || meta.permissionSet,
    harness: requestedKind,
    model,
    cwd,
    config,
    permissionMode: params.permissionMode,
    mode: params.mode,
    explicitPermissionRequest: params.explicitPermissionRequest,
    acknowledgeNoSecurity: !!params.acknowledgeNoSecurity,
    harnessOptions: modelResolved.spec?.harnessOptions || null,
  })
  await wsReserveShell({
    fleetId,
    name: friendlyName,
    tmuxSession,
    cwd,
    model,
    effort: params.effort || meta.effort,
    kind: requestedKind,
    permissionGrant: params.permissionGrant,
    metadata: permissionMetadata(launchPolicy.permissionGrant),
    machineId: params.machineId,
    api,
    ...shellReservationOptions(params),
  })
  const { cmd, sendKeys, cleanupCommand } = await buildCommand({
    requestedKind,
    adapter,
    fleetId,
    tmuxSession,
    model,
    modelProvider: modelResolved.provider,
    name: friendlyName,
    cwd,
    effort: params.effort || meta.effort,
    permissionMode: launchPolicy.permissionMode,
    permissionGrant: launchPolicy.permissionGrant,
    api,
    dnsAlias,
    includePrompt: true,
    leasePolicy: launchPolicy.leasePolicy,
    enforceFence: !!params.enforceFence,
    harnessOptions: launchPolicy.harnessOptions,
    config,
    env: spawnEnv(params, config, requestedKind),
  })
  try {
    const terminated = await (deps.terminateTmuxSession || terminateTmuxSession)(tmuxSession, { tmuxSocket: params.tmuxSocket })
    if (!terminated) {
      throw new SpawnError('launch-failed', `Refresh could not terminate ${tmuxSession}; refusing to launch a replacement.`, { fleetId, tmuxSession })
    }
  } catch (error) {
    cleanupCommand?.()
    throw error
  }
  const launched = await spawnPreparedCommand(params, deps.spawnTmux || spawnTmux, cleanupCommand, tmuxSession, cwd, cmd, { autoDismiss: requestedKind === 'claude', sendKeys, tmuxSocket: params.tmuxSocket, crashLogPath: params.crashLogPath })
  if (!launched) return { ok: true, fleetId, tmuxSession, harness: requestedKind, model, alreadyAlive: true }
  if (requestedKind === 'codex') {
    const injected = await (deps.injectCodexPrompt || injectCodexPrompt)(tmuxSession, codex.kickoffPrompt(friendlyName), { tmuxSocket: params.tmuxSocket })
    if (!injected) {
      recordKickoffFailure(tmuxSession, params.crashLogPath, { name: friendlyName, fleet_id: fleetId, path: 'refresh' })
      throw new SpawnError('launch-failed', `codex prompt injection did not reach ${tmuxSession}`, { fleetId, tmuxSession })
    }
  }
  if (requestedKind === 'agy') {
    const kickoffReport = {}
    const injected = await (deps.rendezvousAgyKickoff || rendezvousAgyKickoff)(tmuxSession, { tmuxSocket: params.tmuxSocket, report: kickoffReport })
    if (!injected) {
      const detail = { name: friendlyName, fleet_id: fleetId, path: 'refresh', stage: kickoffReport.stage || null, paneTail: kickoffReport.pane || null }
      recordKickoffFailure(tmuxSession, params.crashLogPath, detail, 'agy-kickoff-not-delivered')
      throw new SpawnError('launch-failed', `agy kickoff rendezvous did not complete in ${tmuxSession}${detail.stage ? ` (stage: ${detail.stage})` : ''}`, { fleetId, tmuxSession, stage: detail.stage, paneTail: detail.paneTail })
    }
  }
  return { ok: true, fleetId, tmuxSession, harness: requestedKind, model, refreshed: true }
}

function sessionIdOf(params) {
  return params.sessionId || params.session_id || params.session
}

function defaultEnrolledName(params, sessionId) {
  if (params.name && !String(params.name).startsWith('fleet:')) return params.name
  return `agent-${String(sessionId).slice(0, 8)}`
}

// Enroll requires the harness KIND explicitly. Session ids are not unique across
// harnesses, so we never guess by which file happens to exist on disk (Skip: "you
// pass it a session id but not a model… you just have to hope it guesses").
function normalizeSessionKind(kind) {
  const k = String(kind ?? '').trim().toLowerCase()
  return k === 'codex' || k === 'claude' ? k : null
}

export async function launchDoctorYolo(params = {}) {
  const deps = params._deps || {}
  const api = (deps.resolveApi || resolveApi)()
  const requestedKind = String(params.kind || params.harness || 'codex').trim().toLowerCase()
  const adapter = ADAPTERS[requestedKind]
  if (!adapter) throw new SpawnError('launch-failed', `unknown doctor yolo harness: ${requestedKind}`, { kind: requestedKind })
  const name = params.name || `yolo-${Date.now().toString(36).slice(-4)}`
  const cwd = resolveSpawnCwd(params.cwd)
  const rawModel = params.model
  const config = directModelConfig(requestedKind, rawModel)
  const modelSpec = resolveLaunchSpec(rawModel, config)
  const modelResolved = resolveLaunchModel(adapter, rawModel, config, { modelSpec, requestedKind })
  // The daemon's own machine id, not the hostname. They agree on this box and
  // need not anywhere else, and a daemon_key built from the wrong half names a
  // daemon that does not exist — which is a route to nowhere rather than an
  // error.
  const machineId = params.machineId || getMachineId() || os.hostname().split('.')[0]
  const envName = params.activeEnvName || activeEnvName()
  const daemonKey = machineId && envName ? `${machineId}:${envName}` : null
  const mintStorePath = params.mintStorePath || defaultMintStorePath()

  // Idempotent. Skip, 2026-08-19: "Doctor YOLO should not be deleted. It should
  // be made fucking like, item potent and fucking try to finish, like, the rest
  // of the shit."
  //
  // Asked twice for the same name, this launches the agent once. The second call
  // finds the being it already made, re-records the facts a mint owes the ledger,
  // and hands back the same identity — so the repeated command repairs rather
  // than duplicates. Only a live session counts: a recorded mint whose tmux
  // session is gone is an agent to launch again, not one to report as running.
  const existing = existingDoctorYoloMint(mintStorePath, name, envName)
  const existingSession = existing?.processState?.tmux_session || null
  if (existingSession && (await (deps.sessionRuntimeState || sessionRuntimeState)(existingSession, { tmuxSocket: params.tmuxSocket })).runtime) {
    recordDoctorYoloMintFacts({
      mintStorePath,
      localAgentId: existing.mintId,
      fleetId: existing.fleetId || undefined,
      friendlyName: existing.friendlyName || name,
      name,
      tmuxSession: existingSession,
      cwd: existing.launchRecipe?.cwd || cwd,
      harness: existing.launchRecipe?.kind || requestedKind,
      model: existing.launchRecipe?.model || modelResolved.model,
      envName,
      metadata: {
        permissionGrant: 'doctor-yolo',
        shell: true,
        source: 'doctor-yolo',
        ...(daemonKey ? { daemonKey } : {}),
        ...(envName ? { envName } : {}),
      },
    })
    return {
      ok: true,
      reused: true,
      localAgentId: existing.mintId,
      fleetId: existing.fleetId || null,
      name: existing.friendlyName || name,
      tmuxSession: existingSession,
      harness: existing.launchRecipe?.kind || requestedKind,
      model: existing.launchRecipe?.model || modelResolved.model,
      registrationDeferred: !existing.fleetId,
      ...(existing.fleetId ? {} : { registrationError: 'recorded mint never joined the fleet' }),
    }
  }

  const localAgentId = params.localAgentId || params.local_agent_id || newLocalAgentId()
  const tmuxSession = await (deps.uniqueSessionName || uniqueSessionName)(`fleet-${sanitizeSessionName(name)}`, { tmuxSocket: params.tmuxSocket })
  const ownedLocalLedger = params.localAgentLedger ? null : createLocalAgentLedger(params.localAgentLedgerPath || undefined)
  const localAgentLedger = params.localAgentLedger || ownedLocalLedger
  const { cmd, sendKeys, commandTrace, cleanupCommand } = await buildCommand({
    requestedKind,
    adapter,
    fleetId: null,
    localAgentId,
    tmuxSession,
    model: modelResolved.model,
    modelProvider: modelResolved.provider,
    name,
    cwd,
    effort: params.effort,
    permissionMode: 'bypass',
    permissionGrant: 'doctor-yolo',
    api: null,
    dnsAlias: null,
    includePrompt: true,
    leasePolicy: null,
    enforceFence: false,
    harnessOptions: requestedKind === 'codex'
      ? { required: ['--dangerously-bypass-approvals-and-sandbox'], preferences: [] }
      : requestedKind === 'agy'
        ? { required: ['--dangerously-skip-permissions'], preferences: [] }
        : {},
    config,
    // The launched process's route home. Every harness emits FLEET_DAEMON_KEY
    // from TLDA_MACHINE_ID + TLDA_ENV, and the server writes an agent's route
    // from the daemon key its login carries — so without these two the agent
    // logs in routeless and nothing can wake it or deliver to it. This function
    // already resolved both, three lines up, and then passed `params` to
    // `spawnEnv`, which sets them only when the CALLER supplied them. `tlda
    // doctor yolo` never does. What made break-glass agents look routable
    // anyway is that spawnEnv copies process.env, so one launched from another
    // agent's shell inherited that agent's daemon key by accident.
    env: spawnEnv({ ...params, machineId, activeEnvName: envName }, config, requestedKind),
  })
  traceSpawnDecision('doctor-yolo-command', {
    name,
    localAgentId,
    requestedKind,
    model: modelResolved.model,
    cwd,
    tmuxSession,
    commandContainsFence: commandTrace.commandContainsFence,
    commandContainsCodexYolo: commandTrace.commandContainsCodexYolo,
    commandContainsDangerSandbox: commandTrace.commandContainsDangerSandbox,
  })
  let tmuxLaunched = false
  try {
    localAgentLedger.create({
      localAgentId,
      friendlyName: name,
      harness: requestedKind,
      model: modelResolved.model,
      tmuxName: tmuxSession,
      cwd,
      permissionGrant: 'doctor-yolo',
    })
    recordDoctorYoloMintFacts({
      mintStorePath,
      localAgentId,
      name,
      tmuxSession,
      cwd,
      harness: requestedKind,
      model: modelResolved.model,
      envName,
      metadata: {
        permissionGrant: 'doctor-yolo',
        shell: true,
        source: 'doctor-yolo',
        ...(daemonKey ? { daemonKey } : {}),
        ...(envName ? { envName } : {}),
      },
    })
    const launched = await spawnPreparedCommand(params, deps.spawnTmux || spawnTmux, cleanupCommand, tmuxSession, cwd, cmd, {
      autoDismiss: requestedKind === 'claude',
      sendKeys,
      tmuxSocket: params.tmuxSocket,
      crashLogPath: params.crashLogPath,
    })
    tmuxLaunched = launched
    if (!launched) throw new SpawnError('launch-failed', await declinedLaunchMessage(tmuxSession, params), { tmuxSession })
    const promptDeliveryPromise = requestedKind === 'codex'
      ? Promise.resolve((deps.injectCodexPrompt || injectCodexPrompt)(tmuxSession, codex.kickoffPrompt(name), { tmuxSocket: params.tmuxSocket }))
      : requestedKind === 'agy'
        ? Promise.resolve((deps.rendezvousAgyKickoff || rendezvousAgyKickoff)(tmuxSession, { tmuxSocket: params.tmuxSocket }))
        : Promise.resolve(true)
    const registrationPromise = (async () => {
      const serverUp = await (deps.ensureServer || ensureServer)({ api })
      if (!serverUp) throw new Error(`server unavailable at ${api}`)
      return await (deps.wsMintShell || wsMintShell)({
        localAgentId,
        name,
        tmuxSession,
        cwd,
        model: modelResolved.model,
        effort: params.effort,
        kind: requestedKind,
        metadata: {
          permissionGrant: 'doctor-yolo',
          permissionMode: 'bypass',
          shell: true,
          source: 'doctor-yolo',
          ...(daemonKey ? { daemonKey } : {}),
          ...(envName ? { envName } : {}),
        },
        machineId,
        envName,
        daemonKey,
        api,
        ...shellReservationOptions(params),
      })
    })()
    const [promptOutcome, registrationOutcome] = await Promise.allSettled([promptDeliveryPromise, registrationPromise])
    const promptDelivery = promptOutcome.status === 'fulfilled' && promptOutcome.value
      ? null
      : { ok: false, reason: 'unverified' }
    if (registrationOutcome.status === 'fulfilled') {
      const reserve = registrationOutcome.value
      const fleetId = reserve?.server_agent_id || reserve?.agent?.id || null
      if (!fleetId) {
        return {
          ok: true,
          localAgentId,
          fleetId: null,
          tmuxSession,
          harness: requestedKind,
          model: modelResolved.model,
          registrationDeferred: true,
          registrationError: 'server mint returned no server agent id',
          ...(promptDelivery ? { promptDelivery } : {}),
        }
      }
      const assignedName = reserve?.assigned_name || name
      localAgentLedger.bind(localAgentId, fleetId, { friendlyName: assignedName })
      recordDoctorYoloMintFacts({
        mintStorePath,
        localAgentId,
        fleetId,
        friendlyName: assignedName,
        name,
        tmuxSession,
        cwd,
        harness: requestedKind,
        model: modelResolved.model,
        envName,
        metadata: {
          permissionGrant: 'doctor-yolo',
          shell: true,
          source: 'doctor-yolo',
          ...(daemonKey ? { daemonKey } : {}),
          ...(envName ? { envName } : {}),
        },
      })
      return {
        ok: true,
        localAgentId,
        fleetId,
        name: assignedName,
        tmuxSession,
        harness: requestedKind,
        model: modelResolved.model,
        registrationDeferred: false,
        ...(promptDelivery ? { promptDelivery } : {}),
      }
    }
    return {
      ok: true,
      localAgentId,
      fleetId: null,
      tmuxSession,
      harness: requestedKind,
      model: modelResolved.model,
      registrationDeferred: true,
      registrationError: registrationOutcome.reason?.message || String(registrationOutcome.reason),
      ...(promptDelivery ? { promptDelivery } : {}),
    }
  } finally {
    if (!tmuxLaunched) cleanupCommand?.()
    ownedLocalLedger?.close()
  }
}

async function spawnSession(params) {
  const deps = params._deps || {}
  const api = (deps.resolveApi || resolveApi)()
  await (deps.ensureServer || ensureServer)({ api })
  const sessionId = sessionIdOf(params)
  if (!sessionId) throw new SpawnError('launch-failed', 'session spawn requires --session <uuid>')
  const kind = normalizeSessionKind(params.kind)
  if (!kind) {
    throw new SpawnError('launch-failed', 'enlist requires --kind <codex|claude>: session ids are not unique across harnesses', { sessionId })
  }
  if (kind === 'codex') {
    const codexPath = codexRolloutPath(sessionId, { sessionsBase: params.codexSessionsBase })
    if (!codexPath) throw new SpawnError('launch-failed', `No Codex rollout found for session ${sessionId}`, { sessionId })
    return await spawnCodexSession(params, { api, sessionId, codexPath, deps })
  }
  const claudeIdentity = scanClaudeSessionIdentity(sessionId, { projectsBase: params.claudeProjectsBase })
  if (!claudeIdentity) throw new SpawnError('launch-failed', `No Claude JSONL found for session ${sessionId}`, { sessionId })
  return await spawnClaudeSession(params, { api, sessionId, identity: claudeIdentity, deps })
}

async function spawnCodexSession(params, { api, sessionId, codexPath, deps = {} }) {
  const { ownId, localAgentId, agentName, sessionMeta } = scanCodexRolloutIdentity(codexPath)
  if (params.enroll && ownId) {
    throw new SpawnError('launch-failed', `Codex session ${sessionId} is already enrolled as ${ownId}`, { sessionId, fleetId: ownId })
  }
  if (!ownId && !params.enroll) {
    throw new SpawnError('launch-failed', `Codex session ${sessionId} has no fleet registration; use --enroll`, { sessionId })
  }
  // Ids are minted ONLY on create (spawnFresh). A session/enroll spawn must arrive
  // with a resolved seat id — the embedded rollout ownId, or a preallocated agentId
  // from the create path. No `|| newFleetId()` here: an unresolved id is a bug to
  // surface, not a fresh mint that would orphan the seat.
  const fleetId = ownId || params.agentId || params.agent_id
  if (!fleetId) {
    throw new SpawnError('launch-failed', `Cannot resume codex session ${sessionId}: no embedded fleet id and no preallocated seat id. Ids are minted only on create.`, { sessionId })
  }
  const friendlyName = params.name && !String(params.name).startsWith('fleet:')
    ? params.name
    : (agentName || defaultEnrolledName(params, sessionId))
  const cwd = resolveSpawnCwd(params.cwd || sessionMeta.cwd || process.cwd())
  const config = params.config ?? withDaemonModelAliases({}, readDaemonConfigForCwd(cwd))
  const modelResolved = resolveLaunchModel(codex, params.model, config, { requestedKind: 'codex' })
  const model = modelResolved.model
  const tmuxSession = params.tmuxSession || `fleet-${sanitizeSessionName(friendlyName)}`
  if (await (deps.sessionHasRuntime || sessionHasRuntime)(tmuxSession, { tmuxSocket: params.tmuxSocket })) {
    return { ok: true, fleetId, localAgentId, tmuxSession, harness: 'codex', model, resumeId: sessionId, alreadyAlive: true }
  }
  if (params.enroll) await (deps.checkFreshNameAvailable || checkFreshNameAvailable)(friendlyName, { api, serverUp: true })
  const dnsAlias = await (deps.resolveDnsAlias || resolveDnsAlias)(api)
  const launchPolicy = resolveLaunchPolicy({
    permissionGrant: params.permissionGrant,
    permissionSet: params.permissionSet,
    harness: 'codex',
    model,
    cwd,
    config,
    permissionMode: params.permissionMode,
    mode: params.mode,
    explicitPermissionRequest: params.explicitPermissionRequest,
    acknowledgeNoSecurity: !!params.acknowledgeNoSecurity,
    harnessOptions: modelResolved.spec?.harnessOptions || null,
  })
  await (deps.wsReserveShell || wsReserveShell)({
    fleetId,
    name: friendlyName,
    tmuxSession,
    cwd,
    model,
    effort: params.effort,
    kind: 'codex',
    sessionId,
    permissionGrant: params.permissionGrant,
    metadata: permissionMetadata(launchPolicy.permissionGrant),
    machineId: params.machineId,
    api,
    ...shellReservationOptions(params),
  })
  const { cmd, sendKeys, cleanupCommand } = await buildCommand({
    requestedKind: 'codex',
    adapter: codex,
    fleetId,
    tmuxSession,
    model,
    modelProvider: modelResolved.provider,
    name: friendlyName,
    cwd,
    effort: params.effort,
    permissionMode: launchPolicy.permissionMode,
    permissionGrant: launchPolicy.permissionGrant,
    api,
    dnsAlias,
    resumeId: sessionId,
    leasePolicy: launchPolicy.leasePolicy,
    enforceFence: !!params.enforceFence,
    harnessOptions: launchPolicy.harnessOptions,
    config,
    env: spawnEnv(params, config, 'codex'),
  })
  const launched = await spawnPreparedCommand(params, deps.spawnTmux || spawnTmux, cleanupCommand, tmuxSession, cwd, cmd, { sendKeys, tmuxSocket: params.tmuxSocket, crashLogPath: params.crashLogPath })
  if (!launched) return { ok: true, fleetId, tmuxSession, harness: 'codex', model, resumeId: sessionId, alreadyAlive: true }
  await (deps.injectCodexPrompt || injectCodexPrompt)(tmuxSession, codex.kickoffPrompt(friendlyName), { tmuxSocket: params.tmuxSocket })
  return { ok: true, fleetId, tmuxSession, harness: 'codex', model, resumeId: sessionId, enrolled: !!params.enroll }
}

async function spawnClaudeSession(params, { api, sessionId, identity, deps = {} }) {
  if (params.enroll && identity.fleetId) {
    throw new SpawnError('launch-failed', `Claude session ${sessionId} is already enrolled as ${identity.fleetId}`, { sessionId, fleetId: identity.fleetId })
  }
  if (!identity.fleetId && !params.enroll) {
    throw new SpawnError('launch-failed', `Claude session ${sessionId} has no fleet registration; use --enroll`, { sessionId })
  }
  // Ids are minted ONLY on create (spawnFresh). Resolve the seat id from the JSONL
  // identity or a preallocated agentId; no `|| newFleetId()` fallback — an unresolved
  // id surfaces as an error, it does not silently mint and orphan the seat.
  const fleetId = identity.fleetId || params.agentId || params.agent_id
  if (!fleetId) {
    throw new SpawnError('launch-failed', `Cannot resume claude session ${sessionId}: no embedded fleet id and no preallocated seat id. Ids are minted only on create.`, { sessionId })
  }
  const friendlyName = params.name && !String(params.name).startsWith('fleet:')
    ? params.name
    : (identity.agentName || defaultEnrolledName(params, sessionId))
  const cwd = resolveSpawnCwd(params.cwd || identity.cwd || process.cwd())
  const config = params.config ?? withDaemonModelAliases({}, readDaemonConfigForCwd(cwd))
  const modelResolved = resolveLaunchModel(claude, params.model, config, { requestedKind: 'claude' })
  const model = modelResolved.model
  const tmuxSession = params.tmuxSession || `fleet-${sanitizeSessionName(friendlyName)}`
  if (await (deps.sessionHasRuntime || sessionHasRuntime)(tmuxSession, { tmuxSocket: params.tmuxSocket })) {
    return { ok: true, fleetId, localAgentId: identity.localAgentId || null, tmuxSession, harness: 'claude', model, resumeId: sessionId, alreadyAlive: true }
  }
  if (params.enroll) await (deps.checkFreshNameAvailable || checkFreshNameAvailable)(friendlyName, { api, serverUp: true })
  stripSyntheticTail(sessionId, { projectsBase: params.claudeProjectsBase })
  const dnsAlias = await (deps.resolveDnsAlias || resolveDnsAlias)(api)
  const launchPolicy = resolveLaunchPolicy({
    permissionGrant: params.permissionGrant,
    permissionSet: params.permissionSet,
    harness: 'claude',
    model,
    cwd,
    config,
    permissionMode: params.permissionMode,
    mode: params.mode,
    explicitPermissionRequest: params.explicitPermissionRequest,
    acknowledgeNoSecurity: !!params.acknowledgeNoSecurity,
    harnessOptions: modelResolved.spec?.harnessOptions || null,
  })
  await (deps.wsReserveShell || wsReserveShell)({
    fleetId,
    name: friendlyName,
    tmuxSession,
    cwd,
    model,
    effort: params.effort,
    kind: 'claude',
    sessionId,
    permissionGrant: params.permissionGrant,
    metadata: permissionMetadata(launchPolicy.permissionGrant),
    machineId: params.machineId,
    api,
    ...shellReservationOptions(params),
  })
  const { cmd, sendKeys, cleanupCommand } = await buildCommand({
    requestedKind: 'claude',
    adapter: claude,
    fleetId,
    tmuxSession,
    model,
    modelProvider: modelResolved.provider,
    name: friendlyName,
    cwd,
    effort: params.effort,
    permissionMode: launchPolicy.permissionMode,
    permissionGrant: launchPolicy.permissionGrant,
    api,
    dnsAlias,
    resumeId: sessionId,
    includePrompt: false,
    leasePolicy: launchPolicy.leasePolicy,
    enforceFence: !!params.enforceFence,
    harnessOptions: launchPolicy.harnessOptions,
    config,
    env: spawnEnv(params, config, 'claude', { resume: true }),
  })
  const launched = await spawnPreparedCommand(params, deps.spawnTmux || spawnTmux, cleanupCommand, tmuxSession, cwd, cmd, { autoDismiss: true, sendKeys, tmuxSocket: params.tmuxSocket, crashLogPath: params.crashLogPath })
  if (!launched) return { ok: true, fleetId, tmuxSession, harness: 'claude', model, resumeId: sessionId, alreadyAlive: true }
  return { ok: true, fleetId, tmuxSession, harness: 'claude', model, resumeId: sessionId, enrolled: !!params.enroll }
}

export async function spawn(params = {}) {
  const mode = params.spawnMode || (params.refresh ? 'refresh' : params.respawn ? 'respawn' : (sessionIdOf(params) ? 'session' : 'fresh'))
  if (mode === 'refresh') return await spawnRefresh(params)
  if (mode === 'respawn') return await spawnRespawn(params)
  if (mode === 'session') return await spawnSession(params)
  if (mode === 'fresh') {
    const config = params.config ?? withDaemonModelAliases({}, readDaemonConfigForCwd(params.cwd || process.cwd()))
    const modelSpec = resolveLaunchSpec(params.model, config, modelKwargs(params))
    applyNormalizedOptions(params, modelSpec)
    const requestedKind = modelSpec.harness
    const adapter = ADAPTERS[requestedKind]
    if (!adapter) throw new SpawnError('launch-failed', `unknown spawn harness: ${requestedKind}`, { kind: requestedKind })
    return await spawnFresh({ ...params, requestedKind, adapter, modelSpec, config })
  }
  throw new SpawnError('launch-failed', `node spawn supports fresh/refresh/respawn/session, got ${mode}`, { mode })
}
