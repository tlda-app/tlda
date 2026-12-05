#!/usr/bin/env node
/**
 * fleet-daemon — per-machine local agent for the tlda hub server.
 *
 * The daemon is the local bridge from this machine into the tlda server:
 *
 *   1. JSONL watching - stream-tail Claude Code session files in
 *      ~/.claude/projects/<projectHash>/<sessionId>.jsonl, parse new
 *      bytes, and push activity-event + terminal-chat messages over
 *      WebSocket to the server.
 *
 *   2. Document source watching - chokidar watches each tlda project's Git
 *      checkout; a settled edit cluster is committed and pushed as an
 *      immutable proposal ref. Accepted heads arrive through HeadChanged.
 *
 * What it does NOT do:
 *   - No SQLite. The server owns the fleet store.
 *   - No HTTP. Browsers talk to the server, not the daemon.
 *
 * Lifecycle:
 *   - Reads server, permission grant, and machine identity from daemon.yaml;
 *     authentication tokens come from tokens.json.
 *   - Derives a stable machineId from the hostname if missing and persists it
 *     to daemon.yaml.
 *   - Opens WS to ${server}/ws/fleet-daemon?token=...
 *   - Sends `daemon-hello`; waits for `daemon-welcome` with the agent
 *     and project list for this machine, then starts watching.
 *   - Reconnects with exponential backoff on WS drop. State lives on
 *     the server; reconnection is a no-op for the daemon's logical state.
 *   - On reconnect (daemon-welcome after the first), auto-restarts the fleet
 *     MCP for every alive agent with a tmux_session (staggered 500ms apart).
 *     This handles the common case of a server restart disconnecting all MCPs.
 *
 * TODO: individual MCP crash detection (server restart covers the common case)
 *   - Agents' MCPs can crash independently without a server restart.
 *   - To detect these, add a heartbeat: MCP sends a ping every ~60s; server
 *     tracks last_ping_at per agent; daemon polls (or server pushes) agents
 *     whose last_ping_at is stale (> 2min) and restarts them.
 *   - Requires: heartbeat message type in MCP register loop, server
 *     last_ping_at column, and daemon polling logic or server-push "agent-stale".
 *
 * Cursor persistence:
 *   - JSONL byte offsets are persisted to ~/.config/tlda/daemon-cursors.json
 *     keyed by sessionId, including the file's inode. On reconnect or
 *     daemon restart we resume from the saved offset, but only if the
 *     inode still matches — Claude Code rotates JSONLs on compaction
 *     (delete + recreate), and the old offset would point into a
 *     different file.
 *   - On first observation of a session, we start at EOF (no backfill);
 *     historical events would be too expensive to replay.
 *
 * Spec: scratch/fleet-daemon-spec.md (Phase 1).
 */

import { retiredRefusal } from '../daemon/retired-refusal.mjs'
import { claudeAccountApplies, claudeLaneAccount, resolveMintClaudeCenter } from '../agent-launch/claude-center.mjs'
import { mintLaneWarning } from '../agent-launch/paper-lane.mjs'
import { agentAccountChoices, mintForPerson, recordWakeClaudeCenter, resolveWakeClaudeCenter } from '../daemon/wake-center.mjs'
import { createRestart } from '../daemon/restart-core.mjs'
import { readAppSurface } from '../daemon/app-surface.mjs'
import { WebSocket } from 'ws'
import { describeDropped } from '../shared/dropped-documents.mjs'
import { courseItemLinkRefusal } from '../shared/course-book-spec.mjs'
import { createDaemonBrokerTransport } from '../daemon/broker-transport.mjs'
import { createTransportProgress } from '../daemon/transport-progress.mjs'
import { redactUrlCredentials } from '../shared/redact-url-credentials.mjs'
import { createSourceTimingLog } from '../shared/source-timing-log.mjs'
import { courseSourceLocation } from '../shared/course-source-location.mjs'
import { createCourseSitePost } from '../daemon/course-site-post.mjs'
import { createFleetOperationTransport } from '../shared/fleet-operation-transport.mjs'
import fs from 'fs'
import path from 'path'
import os from 'os'
import net from 'node:net'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { fileURLToPath } from 'url'
import { daemonLifecycleSocketPath, daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import {
  getRwToken, DEFAULT_PORT, hasTls,
  CONFIG_DIR as _SHARED_CONFIG_DIR, TLS_CA_PATH,
  getMachineId, saveMachineId, getStatusScanMs, getJsonlTailIdleMs, getMintRegistrationDeadlineMs, getSourceChangeSettleDeadlineMs,
  getNotificationWakeMaxAgeMs, getSuggestRestartCooldownMs,
  getFleetServerUrl, getServerUrl, getActiveEnvName, getRuntimeRoot,
} from '../shared/config.mjs'
import {
  checkRuntimeRoot, readCheckoutSha, runtimeStampLine,
} from '../shared/runtime-root.mjs'
import { terminalInputAllowedFromConfig } from '../shared/terminal-input-policy.mjs'
const VERSION = '0.1.1'
import { createLogger } from '../shared/logger.mjs'
import { daemonInstallIdentity, resolveDaemonIsolation } from '../shared/daemon-identity.mjs'
import { sendActivityEvents } from '../agent-runtime/activity-send.mjs'
import { createActivityDeliveryCounters, ACTIVITY_DELIVERY_STAGES } from '../shared/activity-delivery-counters.mjs'
import {
  ACTIVITY_HEALTH_BOUNDARIES,
  ACTIVITY_HEALTH_OK,
} from '../shared/activity-health.mjs'
import {
  THINKING_SPINNER_RE, INTERRUPT_HINT_RE, THINKING_SCAN_LINES,
} from '../agent-runtime/status-classifier.mjs'
import {
  decideTerminalWatchExit,
  unlinkPidfileIfOwnPid,
} from '../agent-runtime/daemon-guards.mjs'
import { createGitSyncManager, syncRefusalIsCritical } from '../daemon/git-sync-manager.mjs'
import { inspectCompletedBookItem, closeCompletedBookItem, editCompletedBookItem, auditServerSourceHead } from '../daemon/completed-book-item.mjs'
import { createGitProjectSync } from '../daemon/git-project-sync.mjs'
import { createDaemonGitExecutor } from '../daemon/git-executor.mjs'
import { rebuildLinkedProject } from '../daemon/project-rebuild.mjs'
import { validateProjectLinkRestore } from '../daemon/project-link-restore.mjs'
import { requireServerQuietWindowClear } from '../shared/teaching-guard.mjs'
import { resolveMintCwd } from '../daemon/mint-cwd.mjs'
import { prepareProjectAgentDirectoryMove } from '../daemon/project-agent-directory-move.mjs'
import { createJsonlIngestor } from '../daemon/jsonl-ingestor.mjs'
import { actionForSymptom, notificationIsStale, performNotificationSymptomAction, suggestRestartDue } from '../daemon/notification-symptom-action.mjs'
import { createDeferredNotificationWakes, DEFERRED_WAKE_CAUSE } from '../daemon/deferred-notification-wakes.mjs'
import { clearChannelGap, noteChannelGapNoOp } from '../daemon/channel-unreachable.mjs'
import {
  createJsonlProcessBindingReconciler,
  jsonlProcessBindingSignature,
  projectJsonlAgentsFromProcessBindings,
} from '../daemon/jsonl-local-bindings.mjs'
import { createMachineRpc } from '../daemon/machine-rpc.mjs'
import { createTerminalRpc } from '../daemon/terminal-rpc.mjs'
import { createMuseServeSend } from '../agent-runtime/muse-serve-send.mjs'
import { createMuseServeIngest } from '../agent-runtime/muse-serve-ingest.mjs'
import { createAgentRouteResolver } from '../daemon/agent-route.mjs'
import { createProjectWorkingAgents } from '../daemon/project-working-agents.mjs'
import { createDaemonApi, observeDaemonHttp2 } from '../daemon/server-http.mjs'
import { createLocalArtifacts } from '../daemon/local-artifacts.mjs'
import { createPromptPlan } from '../daemon/prompt-plan.mjs'
import { createAgentStatus } from '../daemon/agent-status.mjs'
import { createAgentLiveness, PROCESS as LIVENESS_PROCESS } from '../daemon/agent-liveness.mjs'
import { createEvidenceAdmission } from '../daemon/agent-evidence.mjs'
import { createRemoteEvidence } from '../daemon/remote-evidence.mjs'
import { examineNeverJoinedRow, neverJoinedCutoffIso } from '../daemon/never-joined.mjs'
import { createAgySupervisor } from '../daemon/agy-supervisor.mjs'
import { createGooseSupervisor } from '../daemon/goose-supervisor.mjs'
import { ACTIVITY_NOISE } from '../shared/activity-tool-classification.mjs'
import { createHarnessRuntime } from '../daemon/harness-runtime.mjs'
import { createShadowMirror, historySeedPushSpecs, seedAndConfirmHistory } from '../daemon/shadow-mirror.mjs'
import { BUFFER_BACKPRESSURE_PAUSE_AT } from '../daemon/broker-transport.mjs'
import { EditOperationStore } from '../daemon/edit-operation-store.mjs'
import { reconcileDaemonRoster } from '../daemon/roster-reconcile.mjs'
import { createAgentLauncher } from '../agent-launch/agent-launch.mjs'
import { evictNoticeFor, exitCodeForEvictNotice } from '../daemon/evict-notice.mjs'
import { launchMetadataFromRecipe, launchMintProcess, spawnOptionMetadata } from '../agent-launch/index.mjs'
import { permissionMetadata } from '../agent-launch/permissions.mjs'
import { ensureModesForLiveAgents, rebuildModeFiles, removeModeFiles, setModeForAgent } from '../agent-launch/agent-mode-file.mjs'
import { createCourseLockMirror, removeCourseLockFiles } from '../agent-launch/course-lock-file.mjs'
import { createLocalAgentLedger } from '../agent-launch/local-agent-ledger.mjs'
import { isEnforcedHarness } from '../shared/agent-mode.mjs'
import { listRuntimeSessionNames, listRunningSessionNames, listSessionNames, sessionConfirmedDead, sessionRuntimeState, terminateOwnedTmuxPane, terminateTmuxSession } from '../agent-launch/tmux.mjs'
import { mintSessionName, repoRoot, sanitizeSessionName } from '../agent-launch/identity.mjs'
import { resolvePartialMintRuntime } from '../daemon/partial-mint-runtime-recovery.mjs'
import { resolvePartialMintPermissionAuthority } from '../daemon/partial-mint-permission-authority.mjs'
import { markAgentDead, wsMintShell } from '../agent-launch/register.mjs'
import { resolveLaunchModelSpec } from '../agent-launch/models.mjs'
import { compilePermissionGrant, normalizePermissionGrant, permissionClampLine, permissionGrantProfileName, resolveSpawnGrant } from '../server/lib/permission-grants.mjs'
import { bindAgentRoute } from '../agent-launch/route-binding.mjs'
import { liveIdentityResolverMap } from '../agent-launch/live-identity-resolvers.mjs'
import { resolveIdentityUntil } from '../agent-launch/resolve-identity-until.mjs'
import { claudeProjectsBaseForConfig } from '../agent-launch/resume.mjs'
import {
  applyDaemonGrants,
  createPermissionLedger,
  defaultDaemonConfigPath,
  permissionLedgerPathFromDaemonConfig,
  readDaemonConfig,
  readDaemonConfigForCwd,
  withDaemonModelAliases,
} from '../agent-launch/permission-ledger.mjs'
import { acquireSingletonLock, daemonSingletonLockPath } from '../agent-runtime/singleton-lock.mjs'
import { createDaemonMintCore, launchNeedsIdentityDiscovery, recordedMintIdentity } from '../daemon/mint-core.mjs'
import { MintStore } from '../daemon/mint-store.mjs'
import { createDaemonWakeCore } from '../daemon/wake-core.mjs'
import { compileWakePermissionProfile } from '../daemon/wake-permission-profile.mjs'
import { resolveWakeModelOverride, assertWakeModelGrant, validateWakeModelContinuation } from '../daemon/wake-model.mjs'
import { createLagProfiler } from '../server/lib/lag-profiler.mjs'
import { createContinuousProfiler } from '../server/lib/continuous-profiler.mjs'
import {
  invalidProjectSourceEnvironmentOwners,
  projectBelongsToWorld as projectBelongsToEnvironment,
  projectWorldsPath,
  readProjectWorlds as readProjectSourceEnvironmentOwners,
} from '../shared/project-worlds.mjs'
import { agentCapFromConfig, createAgentCapGate } from '../daemon/agent-cap.mjs'
import { loadLocallyBoundProjects as loadBoundProjectMetadata } from '../daemon/locally-bound-projects.mjs'
import { recipeForWake } from '../shared/bot-declaration.mjs'
import { cachedSeatUsage } from '../agent-launch/availability.mjs'
import { mintSeatVerdictFrom } from '../daemon/mint-seat-verdict.mjs'
const log = createLogger('daemon')
const recordSourceTiming = createSourceTimingLog(log)

// CONFIG_DIR holds daemon configuration, cursors, PID and log files. Defaults to
// ~/.config/tlda. TLDA_CONFIG_DIR plus PROJECTS_DIR lets tests/dev rigs
// start a second daemon without clobbering the live daemon's PID file or JSONL
// tails.
const CONFIG_DIR = _SHARED_CONFIG_DIR
const PROJECT_WORLDS_FILE = projectWorldsPath(_SHARED_CONFIG_DIR)
const DAEMON_CONFIG_FILE = defaultDaemonConfigPath(CONFIG_DIR)
const daemonSpawnConfig = readDaemonConfig(DAEMON_CONFIG_FILE)
const TERMINAL_INPUT_ALLOWED = terminalInputAllowedFromConfig(daemonSpawnConfig)
const CONFIGURED_ENV_NAMES = Object.keys(daemonSpawnConfig.environments?.values || {})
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
function getDaemonFleetServerUrl() {
  return getFleetServerUrl()
}
function getDaemonStoreUrl() {
  return getServerUrl()
}
const ACTIVE_ENV = getActiveEnvName()
if (!ACTIVE_ENV) {
  console.error('[fleet-daemon] REFUSING to start without a named active environment; daemon env is required')
  process.exit(1)
}
// Stable per-machine identifier. Uses the short hostname (hostname -s) —
// human-readable in the DB, stable across reboots, and the fleet MCP runs
// the same derivation so agent ↔ daemon mapping is consistent without
// coordination. Skip has one Mac; collision avoidance is future work.
function deriveMachineId() {
  // os.hostname() may return an FQDN like "skip-air.local" or
  // "skip-air.tail-scale.ts.net" — strip everything after the first dot
  // so the id is the same on a Tailscale-renamed box.
  return os.hostname().split('.')[0]
}

let MACHINE_ID = getMachineId()
if (!MACHINE_ID) {
  MACHINE_ID = deriveMachineId()
  saveMachineId(MACHINE_ID)
  log.info(`derived machine_id=${MACHINE_ID} (saved to daemon.yaml)`)
}
const DAEMON_STATE_SUFFIX = daemonStateSuffix(ACTIVE_ENV)
const CURSORS_FILE = path.join(CONFIG_DIR, `daemon-cursors${DAEMON_STATE_SUFFIX}.json`)
const MUSE_HISTORY_FILE = path.join(CONFIG_DIR, `daemon-muse-history${DAEMON_STATE_SUFFIX}.json`)
const PID_FILE = path.join(CONFIG_DIR, `fleet-daemon${DAEMON_STATE_SUFFIX}.pid`)
// Where a kickoff that never landed leaves its stage and pane tail: the same
// per-agent spawn crash log the CLI launch writes. This is not `crashLogPath`,
// which would also move the launch onto the shell route with crash capture.
const kickoffLogPath = id => path.join(CONFIG_DIR, 'spawn-crashes', `${String(id || 'unknown').replace(/[^A-Za-z0-9_.:-]/g, '_')}.log`)
const SOURCE_BINDINGS_FILE = path.join(CONFIG_DIR, `source-bindings${DAEMON_STATE_SUFFIX}.json`)
const PERMISSION_LEDGER_FILE = permissionLedgerPathFromDaemonConfig(daemonSpawnConfig, CONFIG_DIR)
let _onPermissionLedgerProcessBindingChange = null
let _processBindingEpoch = 0
let _cachedJsonlBindingAgents = null
let _cachedJsonlBindingEpoch = -1
const permissionLedger = createPermissionLedger(PERMISSION_LEDGER_FILE, {
  onProcessBindingChange: event => {
    _processBindingEpoch++
    _cachedJsonlBindingAgents = null
    _onPermissionLedgerProcessBindingChange?.(event)
  },
})
applyDaemonGrants(permissionLedger, daemonSpawnConfig)
const resolveAgentRoute = createAgentRouteResolver({
  permissionLedger,
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
})

// Every window written to disk as a `.cpuprofile`, quiet windows included, so a
// question about any recent interval can be answered afterwards.
const continuousProfiler = createContinuousProfiler({
  dir: path.join(CONFIG_DIR, `profiles-daemon${DAEMON_STATE_SUFFIX}`),
})
continuousProfiler.start().catch(e => {
  console.error('[profiler] FAILED TO START — no daemon profile will be recorded:', e?.message || e)
})

// Supplemental to the profile above: samples on V8's sampler thread and writes a
// ranked report when the event loop stalls past its threshold. It answers what
// was on the stack when the loop jammed, not where the time went.
const lagProfiler = createLagProfiler({
  dir: path.join(CONFIG_DIR, `lag-profiles-daemon${DAEMON_STATE_SUFFIX}`),
})
lagProfiler.start().catch(e => {
  console.error('[lag-profiler] FAILED TO START — daemon stalls will not be captured:', e?.message || e)
})

const LOG_FILE = path.join(CONFIG_DIR, `fleet-daemon${DAEMON_STATE_SUFFIX}.log`)
const LOCAL_RPC_SOCKET = daemonLifecycleSocketPath(CONFIG_DIR, ACTIVE_ENV)
// Records waiting to be published to the broker; see daemon/broker-transport.mjs.
const BROKER_BUFFER_FILE = path.join(CONFIG_DIR, `daemon-broker-buffer${DAEMON_STATE_SUFFIX}.sqlite`)
const EDIT_OPERATION_STORE_FILE = path.join(CONFIG_DIR, `edit-operations${DAEMON_STATE_SUFFIX}.sqlite`)
const PROJECTS_DIR = process.env.PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects')

// ---------- config / machine identity ----------


// This daemon's own install path — distinguishes a main-tree daemon from a
// worktree/dev-rig one, both at startup (the isolation guard below) and on the
// server (the daemon-hello backstop: two distinct installs can't claim the same
// scoped daemon identity). Resolve symlinks so the comparison is on the real path.
const INSTALL_PATH = (() => {
  try { return fs.realpathSync(fileURLToPath(import.meta.url)) }
  catch { return fileURLToPath(import.meta.url) }
})()

// §4b guard: a worktree/dev-rig daemon must never silently join the LIVE fleet
// as the shared machine_id (tonight a worktree daemon claimed "air" and evicted
// the real one). Refuse to start when an isolation signal is set but isolation
// is incomplete, instead of falling through to the live config. Fail loud.
{
  // A release cut by the deploy hook is a detached worktree by construction, so
  // the declared runtimeRoot is what separates "deployed runtime" from "somebody's
  // rig". Pass it in; without it this guard refuses the sanctioned runtime tree.
  const guardActualRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { runtimeRoot: guardRuntimeRoot, declared: guardDeclared } = getRuntimeRoot(ACTIVE_ENV, guardActualRoot)
  const { refuseReason } = resolveDaemonIsolation({
    env: process.env,
    scriptPath: INSTALL_PATH,
    declaredRuntimeRoot: guardDeclared ? guardRuntimeRoot : null,
  })
  if (refuseReason) {
    log.error(`refusing to start: ${refuseReason}`)
    process.stderr.write(`[fleet-daemon] REFUSING TO START — ${refuseReason}\n`)
    process.exit(1)
  }
}

// The daemon config (fence profiles + model aliases) is re-read from daemon.yaml
// fresh on every loadDaemonLaunchConfig() call — including per-spawn reads in the agent-launch
// module — so edits to daemon.yaml take effect on the NEXT spawn without a daemon restart. Both levers
// ride this single read: withDaemonModelAliases injects daemonConfig.profiles
// (fence) AND daemonConfig.models (aliases) into the config that permission grant
// resolution consumes. Keep-last-good: a malformed daemon.yaml (readDaemonConfig throws) must
// never half-apply — fall back to the last successfully parsed config and warn.
// Running agents' leases are untouched; only new spawns re-read. The startup const
// daemonSpawnConfig still seeds the ledger path + startup grants (those must not
// move without a restart), and seeds _lastGoodDaemon here.
let _lastGoodDaemon = daemonSpawnConfig
function loadDaemonLaunchConfig() {
  let freshDaemon
  try {
    freshDaemon = readDaemonConfig(DAEMON_CONFIG_FILE)
    _lastGoodDaemon = freshDaemon
  } catch (e) {
    log.warn(`daemon config re-read failed, using last good: ${e.message}`)
    freshDaemon = _lastGoodDaemon
  }
  return withDaemonModelAliases({}, freshDaemon)
}

const config = loadDaemonLaunchConfig()
// The daemon is the local relay for the active named environment. The
// environment name selects the complete database/store authority; TLDA_SERVER is
// not a second selector.
const SERVER = getDaemonFleetServerUrl()
const http2Recovery = observeDaemonHttp2({ servers: [SERVER, getDaemonStoreUrl()], log })
// The active environment NAME (TLDA_ENV -> environments.default). This is the
// single selector we propagate to spawned agents so their MCP resolves the same
// complete environment (database + store) the daemon did. A stray default cannot
// then misroute a spawn, because the spawn carries the real active name.
{
  // Same guard, second call site. It has to carry the declared runtime root too:
  // patching only the first one left this one refusing the release, and the
  // daemon crash-looped for another deploy cycle saying exactly what the first
  // guard had already stopped saying.
  const { runtimeRoot: lateRuntimeRoot, declared: lateDeclared } = getRuntimeRoot(ACTIVE_ENV, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'))
  const { refuseReason } = resolveDaemonIsolation({
    env: process.env,
    scriptPath: INSTALL_PATH,
    declaredRuntimeRoot: lateDeclared ? lateRuntimeRoot : null,
  })
  if (refuseReason) {
    log.error(`refusing to start: ${refuseReason}`)
    process.stderr.write(`[fleet-daemon] REFUSING TO START — ${refuseReason}\n`)
    process.exit(1)
  }
}
// What the server knows this daemon's install by (shared/daemon-identity.mjs
// daemonInstallIdentity): the declared runtime root's path when it runs from
// it, so an upgrade is the same install; INSTALL_PATH otherwise. The hello,
// the goodbye and the refusal it reads all name this. RUNTIME_SHA is the
// release it actually runs, which the declared path no longer says.
const DAEMON_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// One course item posted to the class site from the app (daemon/course-site-post.mjs).
const courseSitePost = createCourseSitePost({ appRoot: DAEMON_ROOT, hasCheckout: project => Boolean(sourceSync.getSourceDir(project)) })
const INSTALL_IDENTITY = (() => {
  const { runtimeRoot, declared } = getRuntimeRoot(ACTIVE_ENV, DAEMON_ROOT)
  return daemonInstallIdentity({ scriptRealPath: INSTALL_PATH, actualRoot: DAEMON_ROOT, runtimeRoot, declared })
})()
const RUNTIME_SHA = readCheckoutSha(DAEMON_ROOT)
// Scoped singleton lock. Same path for a given machine + environment no matter
// which install/worktree launched us, so daemons that claim the same local
// environment collide while stable/testing lanes can coexist.
const DAEMON_LOCK_SCOPE = `${MACHINE_ID}:${ACTIVE_ENV}`
const LOCK_FILE = daemonSingletonLockPath({ configDir: CONFIG_DIR, origin: DAEMON_LOCK_SCOPE })

// HARD INVARIANT — a dev daemon literally cannot target the real fleet.
// `tlda-dev serve --sandbox` starts its daemon with TLDA_DEV_DAEMON=<the exact
// sandbox base it stood up> and TLDA_ENV=<the sandbox environment>. When
// TLDA_DEV_DAEMON is set, the named environment must resolve to that authorized base
// on a non-:5176 port, so this daemon can never join the real fleet.
if (process.env.TLDA_DEV_DAEMON) {
  let ok = false
  try {
    const u = new URL(SERVER)
    ok = SERVER === process.env.TLDA_DEV_DAEMON && !!u.port && Number(u.port) !== DEFAULT_PORT
  } catch { ok = false }
  if (!ok) {
    console.error(`[fleet-daemon] REFUSING to start dev daemon: resolved SERVER=${SERVER} is not the authorized sandbox target (${process.env.TLDA_DEV_DAEMON}) on a non-${DEFAULT_PORT} port. A dev daemon must never join the real fleet.`)
    process.exit(1)
  }
}

const TOKEN = getRwToken()
const daemonApi = createDaemonApi({ server: SERVER, token: TOKEN })
const TMUX_SOCKET = config.tmuxSocket || null
// Reserve where a new process is needed, after existing-runtime recovery.
// A wake for a still-running process must not be refused at the RPC door.
const launchCap = createAgentCapGate({
  readCap: () => agentCapFromConfig(readDaemonConfig(DAEMON_CONFIG_FILE)),
  probe: () => listRuntimeSessionNames({ tmuxSocket: TMUX_SOCKET }),
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  runtimeTimeoutMs: () => getMintRegistrationDeadlineMs(),
  terminate: ownership => terminateOwnedTmuxPane(ownership, { tmuxSocket: TMUX_SOCKET }),
})
const TMUX_ARGS = TMUX_SOCKET ? ['-L', TMUX_SOCKET] : []

// boot_id — monotonic per process start. Used by the server to break ties
// when two daemons claim the same machine_id (newer wins, older evicted).
const BOOT_ID = Date.now()
const USER = os.userInfo().username
const HOSTNAME = os.hostname()

let jsonlIngestor
let daemonMintCore

// ---------- daemon state ----------

let _serverReady = false
let agents = []                   // current agent list
let serverProjects = []           // unfiltered project list from this world server
let projects = []                 // projects owned by this daemon config
let _lastSessionWatcherRosterSig = ''
let jsonlBindingReconciler
let terminalRpc
let activityDeliveryMetricsTimer = null
const desiredTailReconcileTimer = setInterval(() => {
  jsonlIngestor?.reconcileDesiredTails?.()
    .catch(error => log.error(`desired JSONL tail reconciliation failed: ${error?.stack || error?.message || error}`))
}, 30_000)
desiredTailReconcileTimer.unref?.()

const TERMINAL_SIZE_POLL_MS = parseInt(process.env.TLDA_TERMINAL_SIZE_POLL_MS, 10) || 5000

const harnessRuntime = createHarnessRuntime({
  tmuxArgs: TMUX_ARGS,
  log,
})

const daemonActivityDeliveryCounters = createActivityDeliveryCounters({
  origin: 'daemon',
  onChange: () => scheduleActivityDeliveryMetrics(),
})

function scheduleActivityDeliveryMetrics() {
  if (activityDeliveryMetricsTimer) return
  activityDeliveryMetricsTimer = setTimeout(() => {
    activityDeliveryMetricsTimer = null
    sendActivityDeliveryMetrics('counter-change')
  }, 1000)
  activityDeliveryMetricsTimer?.unref?.()
}

function sendActivityDeliveryMetrics(reason = 'snapshot') {
  if (!brokerLink.connected) return false
  // The broker buffer's depth rides inside metrics: the server stores metrics
  // opaquely per daemon and /api/diagnostics/live-perf serves it back.
  let outbox = null
  try {
    outbox = { pending: brokerLink.bufferDepth(), warnAt: BUFFER_BACKPRESSURE_PAUSE_AT }
  } catch {
    outbox = null
  }
  return brokerLink.send({
    type: 'activity-delivery-metrics',
    reason,
    machine_id: MACHINE_ID,
    env_name: ACTIVE_ENV,
    boot_id: BOOT_ID,
    metrics: {
      ...daemonActivityDeliveryCounters.snapshot(),
      ...(outbox ? { outbox } : {}),
    },
  })
}

// ---------- activity event buffer ----------

function bufferActivity(agentId, evts) {
  const daemonReceivedAtMs = Date.now()
  const activeDaemonKey = `${MACHINE_ID}:${ACTIVE_ENV}`
  const activeBinding = permissionLedger.getProcessBinding(agentId, activeDaemonKey)
  // Resolve this batch's source paths from its one binding. Projecting the
  // entire fleet per event blocks source saves behind activity ingestion.
  const agent = projectJsonlAgentsFromProcessBindings(activeBinding ? [activeBinding] : [], {
    daemonKey: activeDaemonKey,
  })[0] || agents.find(item => item.id === agentId)
  const cwd = agent?.cwd || agent?.metadata?.cwd
  daemonActivityDeliveryCounters.record(
    ACTIVITY_DELIVERY_STAGES.JSONL_EXTRACTED,
    { type: 'activity-event' },
    evts.length,
    { agent: agentId }
  )
  const stampedEvents = evts.map(evt => {
    const existing = evt?.daemonReceivedAtMs == null || evt.daemonReceivedAtMs === ''
      ? null
      : Number(evt.daemonReceivedAtMs)
    const stamped = Number.isFinite(existing) ? evt : {
      ...evt,
      daemonReceivedAt: new Date(daemonReceivedAtMs).toISOString(),
      daemonReceivedAtMs,
    }
    const filePath = stamped?.input?.file_path || stamped?.input?.path
    const absolutePath = filePath && (path.isAbsolute(filePath) ? filePath : (cwd ? path.resolve(cwd, filePath) : null))
    const source = absolutePath ? sourceSync.sourceFileForAbsolutePath(absolutePath) : null
    const operation = stamped?.input?.edit_operation
    const files = operation?.files?.map(file => {
      const absolute = path.isAbsolute(file.path) ? file.path : (cwd ? path.resolve(cwd, file.path) : null)
      return absolute ? sourceSync.sourceFileForAbsolutePath(absolute)?.file : null
    }).filter(Boolean)
    const normalizedOperation = operation && files?.length ? {
      ...operation, operation_id: `${agentId}:${operation.operation_id}`, files: [...new Set(files)].map(file => ({ path: file })),
      ...(operation.changes ? { changes: operation.changes.map(change => {
        const absolute = change.path && (path.isAbsolute(change.path) ? change.path : (cwd ? path.resolve(cwd, change.path) : null))
        return { ...change, ...(absolute ? { path: sourceSync.sourceFileForAbsolutePath(absolute)?.file || change.path } : {}) }
      }) } : {}),
    } : null
    if (absolutePath && normalizedOperation) jsonlIngestor.recordEdit(agentId, absolutePath, normalizedOperation)
    const normalized = normalizedOperation ? { ...stamped, input: { ...stamped.input, edit_operation: normalizedOperation } } : stamped
    return source ? { ...normalized, project: source.project, sourceFile: source.file } : normalized
  })
  // A JSONL line is a per-turn heartbeat. Warm the liveness cache keyed by
  // tmux_session so rpcCheckAlive / wake read "alive" from observed activity,
  // without a fleet-wide background demotion sweep.
  if (activeBinding?.tmuxSession) alivenessCache.set(activeBinding.tmuxSession, true)
  const toolActivity = [...stampedEvents].reverse().find(event =>
    event?.tool && !String(event.tool).startsWith('_'))
  if (activeBinding) {
    const sourceTimes = stampedEvents.map(event => Date.parse(event.ts)).filter(Number.isFinite)
    admitEvidence({
      agentId,
      source: 'transcript',
      atMs: sourceTimes.length ? Math.max(...sourceTimes) : daemonReceivedAtMs,
      activity: 'active',
      ...(toolActivity && typeof toolActivity.tool === 'string' ? { tool: toolActivity.tool } : {}),
    })
  }
  sendMsg({
    type: 'activity-health',
    agent_id: agentId,
    state: ACTIVITY_HEALTH_OK,
    boundary: ACTIVITY_HEALTH_BOUNDARIES.LAST_ACTIVITY,
    reason: 'activity extracted from harness stream',
    ts: new Date(daemonReceivedAtMs).toISOString(),
    last_known_good_at: new Date(daemonReceivedAtMs).toISOString(),
    last_activity_at: new Date(daemonReceivedAtMs).toISOString(),
  })
  return sendActivityEvents(agentId, stampedEvents, sendMsg)
}

function bufferHistoricalActivity(agentId, evts) {
  daemonActivityDeliveryCounters.record(
    ACTIVITY_DELIVERY_STAGES.JSONL_EXTRACTED,
    { type: 'activity-event' },
    evts.length,
    { agent: agentId }
  )
  return sendActivityEvents(agentId, evts.map(event => ({ ...event, historical: true })), sendMsg)
}

// ---------- JSONL ingestion ----------
function currentJsonlBindingAgents() {
  if (_cachedJsonlBindingAgents && _cachedJsonlBindingEpoch === _processBindingEpoch) {
    return _cachedJsonlBindingAgents
  }
  // Summaries, not grants: this is the daemon's hot read, and nothing
  // downstream of it looks at a permission grant.
  const epoch = _processBindingEpoch
  const projected = Object.freeze(
    projectJsonlAgentsFromProcessBindings(permissionLedger.listProcessBindingSummaries(), {
      daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    }),
  )
  if (epoch === _processBindingEpoch) {
    _cachedJsonlBindingAgents = projected
    _cachedJsonlBindingEpoch = epoch
  }
  return projected
}

const editOperationStore = new EditOperationStore(EDIT_OPERATION_STORE_FILE)
jsonlIngestor = createJsonlIngestor({
  configDir: CONFIG_DIR,
  cursorsFile: CURSORS_FILE,
  museHistoryFile: MUSE_HISTORY_FILE,
  projectsDir: PROJECTS_DIR,
  jsonlTranscriptRoots: daemonSpawnConfig.jsonlTranscriptRoots,
  accounts: daemonSpawnConfig.accounts,
  daemonDir: path.dirname(fileURLToPath(import.meta.url)),
  log,
  sendMsg,
  sendMsgWithReply,
  isConnected: () => brokerLink.connected,
  isServerReady: () => _serverReady,
  getAgents: currentJsonlBindingAgents,
  listSessions: rpcListSessions,
  selectAgentKind: harnessRuntime.resolveAgentKind,
  harnessAdapters: harnessRuntime.harnessAdapters,
  permissionLedger,
  bufferActivity,
  getAdmit: () => admitEvidence,
  onWatcherCaughtUp: agentId => agentStatus?.armAgent?.(agentId),
  bufferHistoricalActivity,
  // Evaluated per backfill batch, long after module evaluation -- the closure
  // over brokerLink (declared below) is safe for the same reason sendMsg is.
  getOutboxDepth: () => brokerLink.bufferDepth(),
  extractActivityEvents: harnessRuntime.extractActivityEvents,
  activityDeliveryCounters: daemonActivityDeliveryCounters,
  editOperationStore,
  jsonlTailIdleMs: getJsonlTailIdleMs(),
  recordMintMarker: marker => {
    if (!daemonMintCore) throw new Error('daemon mint core is not initialized')
    Promise.resolve()
      .then(async () => {
        if (marker.fleet_id) {
          await daemonMintCore.recordSeat(marker.mint_id, {
            fleet_id: marker.fleet_id,
            friendly_name: marker.friendly_name,
          })
        }
        await daemonMintCore.recordSession(marker.mint_id, marker)
      })
      .catch(error => log.error(`mint marker fact write failed for ${marker.mint_id}: ${error.message}`))
  },
  resolveMintFacts: marker => mintStore.get(marker?.mint_id) || mintStore.getByFleetId(marker?.fleet_id),
  machineId: MACHINE_ID,
  envName: ACTIVE_ENV,
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
})

jsonlBindingReconciler = createJsonlProcessBindingReconciler({
  listProcessBindings: () => permissionLedger.listProcessBindingSummaries(),
  sync: agents => jsonlIngestor.sync(agents),
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  log,
})

// Muse serve-mode finished-turn feed: the bridge appends raw view
// notifications to `<stateDir>/view.jsonl`; this tails that file per
// serve-mode muse agent through the same mapping + parser + extractor as the
// durable path. Finished turns only — live progress stays out of scope.
// The durable tail owns an agent's rows while it watches the durable session
// file, so the serve feed advances past (without emitting) any view.jsonl
// bytes for a durable-tailed agent and covers only the rest. Every serve row
// carries a stable muse-serve: operation identity for the server duplicate
// guard; the durable/backfill muse-history: keyspace is untouched.
const museServeIngest = createMuseServeIngest({
  bufferActivity,
  log,
  isDurableTailed: agent => {
    try {
      return !!jsonlIngestor?.hasWatcherForAgent?.(agent, 'muse')
    } catch {
      // Watcher lookup failure must not suppress the serve feed; fall back
      // to emitting (a duplicate row dedupes server-side, a dropped row is
      // lost).
      return false
    }
  },
})

// ---------- source watching ----------
const daemonGitExecutor = createDaemonGitExecutor()
const sourceSync = createGitSyncManager({
  bindingsFile: SOURCE_BINDINGS_FILE,
  daemonId: `${MACHINE_ID}:${ACTIVE_ENV}`,
  server: SERVER,
  token: TOKEN,
  log,
  execFile: daemonGitExecutor.execFile,
  createProjectSync: options => createGitProjectSync({ ...options, execFileImpl: daemonGitExecutor.execFile }),
  // Worlds ownership, read fresh per check: sync() starts every locally-bound
  // record, and this is the gate that keeps another environment's checkouts
  // stopped. Unmapped directories belong everywhere, as before.
  ownsSourceDir: sourceDir => projectBelongsToEnvironment(
    { sourceDir },
    ACTIVE_ENV,
    readProjectSourceEnvironmentOwners(PROJECT_WORLDS_FILE),
  ),
  // Missed-watch recovery scoping: the live viewing map, read over the
  // existing authenticated daemon API, so the sweep only stats trees someone
  // is looking at instead of polling every binding.
  fetchViewing: () => daemonApi('GET', '/api/fleet/viewing'),
  // Commit-time actor stamp, answered from the ingester's edit records: the
  // newest unconsumed record whose content this commit carries
  // (`resolveCommittedEditor`). A failed lookup throws into the sync's
  // `actorMessageBody`, which stamps `record-failed` and still commits.
  resolveProposalActor: async ({ sourceDir, members, readContent }) => {
    if (!Array.isArray(members) || members.length === 0) return { unknown: 'no-members' }
    const agent = await jsonlIngestor.resolveCommittedEditor(sourceDir, members, readContent)
    return agent ? { actor: agent } : { unknown: 'no-observed-edit' }
  },
  // Once the revision is submitted, the records it committed are consumed and
  // credit no later settle.
  settleProposalActor: ({ sourceDir, members, readContent, revision }) =>
    jsonlIngestor.settleCommittedEdits(sourceDir, members, readContent, revision),
  // The admission names the actor the revision's own trailer names, so the
  // chat message and the commit cannot disagree.
  onProposalSubmitted: async ({ project, revision, proposalRef, forceRebuild = false, explicitOperation, teaching, actor = null }) => {
    const editedBy = actor || null
    // Measured on Skip's deck, 2026-10-20/21, 144 confirmations that timed out
    // at the 15 s default: 136 were processed by the server AFTER the deadline
    // (median 44 s late, max 369 s) and 0 were lost; the handler itself takes
    // about 70 ms, and the lateness sits where the server's event loop stalls
    // for a minute or more while a build finishes. A deadline inside that
    // lateness turns an admitted save into a reported failure. This bound is
    // for a server that never answers, not one that answers late.
    const startedAt = new Date().toISOString()
    const startedMono = performance.now()
    let outcome = 'error'
    let errorText = null
    try {
      recordSourceTiming('source-proposal-confirmation', { phase: 'start', project, revision, proposalRef, startedAt })
      const admitted = await sendMsgWithReply({ type: 'source-proposal-admit', project, revision, ref: proposalRef, retry_terminal: forceRebuild, ...(editedBy ? { editedBy } : {}), ...(explicitOperation ? { explicitOperation, teaching } : {}) }, { timeoutMs: PROPOSAL_ADMIT_CONFIRM_TIMEOUT_MS })
      if (!admitted?.ok) throw new Error(`${project}: server did not confirm proposal admission`)
      log.info(`${project}: proposal admission confirmed id=${admitted.submissionId} state=${admitted.state} started_once=${admitted.startedOnce} lifecycle_present=${admitted.lifecyclePresent} reason=${admitted.terminalReason || 'none'}`)
      outcome = 'confirmed'
    } catch (error) {
      outcome = error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'ERR_SOURCE_START_CANCELLED' ? 'cancelled' : 'error'
      errorText = redactUrlCredentials(error?.message || String(error))
      throw error
    } finally {
      recordSourceTiming('source-proposal-confirmation', { phase: 'end', project, revision, proposalRef, startedAt, endedAt: new Date().toISOString(), durationMs: performance.now() - startedMono, outcome, error: errorText })
    }
  },
  // A settle that leaves a tracked document out of the revision still reports
  // success, and on the watcher path there is no command output for it to
  // report into. `daemon-warning` is the one path from here to a person: the
  // server turns it into a chat message. Severity stays default so this does
  // not raise the per-document sync-error sentinel — nothing is broken, a file
  // is simply not in the project.
  onDocumentsDropped: ({ project, dropped }) => {
    const message = describeDropped(dropped)
    log.warn(`${project}: ${message}`)
    sendMsg({ type: 'daemon-warning', project, warning: 'document-not-in-revision', message, dropped })
  },
  // A REFUSED settle, said where a person is. Same path and the same reasoning
  // as the callback above: the watcher has no command output to report into,
  // and `daemon-warning` is the one route from here to somebody.
  //
  // What this is for: a checkout standing on a branch the daemon does not
  // manage is refused `not-on-work-branch`, and until now the only trace was a
  // line in this daemon's own log file. The person's edit commits, their tree
  // goes clean, nothing errors, and the project never receives a revision — so
  // sync looks like it worked.
  //
  // The branch rule itself is unchanged and deliberately so. Skip: "if you have
  // a daemon-managed branch checked out, it commits, and pushes, and all that
  // shit. otherwise it doesn't." Nothing here pushes a branch the daemon does
  // not manage; the refusal stands, it just stops being silent.
  //
  // `not-on-work-branch` ALSO raises the per-document sync-error sentinel, and
  // that is a change from the first version of this callback, which said the
  // badge "would be a product decision nobody asked for". Somebody asked.
  //
  // Skip, 2026-09-09: *"tmrw mornibg when i go to work on my class like it
  // shoild be like sit down; work on pic-dev; all good?"* The chat this already
  // sends goes to `SERVER_OWNER_ID`, which on a deployed box is the container's
  // OS user and not a person — measured on pic-dev, where ten of ten daemon
  // warnings were addressed to `fleet:root` and no `skip` identity exists at
  // all. The sentinel is the surface that does not depend on who anybody is:
  // whoever opens the project sees it.
  //
  // `not-on-work-branch` and `WrongHead` raise the badge: both eat an edit in
  // silence — the tree goes clean, nothing errors, and the project never
  // receives a revision. The first version stopped at the branch rule and
  // called widening "a separate decision"; Skip made it on 2026-10-21, after
  // a night in which every save of his deck was refused WrongHead and the one
  // chat line about it went to the owner identity nobody was logged in as:
  // "the problem is fucking a complete lack of fucking information".
  // `conflict-held` still tells its own story through the conflict pill.
  onSyncRefused: ({ project, status, reason, head, revision, workBranch, actor }) => {
    log.warn(`${project}: ${reason}`)
    sendMsg({
      type: 'daemon-warning', project, warning: `sync-refused:${status}`, message: reason, head, revision, workBranch, actor,
      ...(syncRefusalIsCritical(status) ? { severity: 'critical' } : {}),
    })
  },
  onSourceStartupWarning: ({ project, sourceDir, reason, observedAt }) => {
    sendMsg({ type: 'daemon-warning', project, warning: 'source-startup-warning',
      message: reason, sourceDir, observedAt })
  },
  // The server's record is the authority for a project's documents, so a
  // root the daemon adds (the in-app adopt click) is written there first.
  addDocumentRoot: async ({ project, path }) => {
    const record = await daemonApi('POST', `/api/projects/${encodeURIComponent(project)}/document-roots`, { path })
    return record?.documentRoots || null
  },
  // A notice with no state: this checkout's sync state may have changed, so
  // the server's readers ask again. The server computes the state itself.
  onSyncChanged: ({ project }) => {
    sendMsg({ type: 'daemon-sync-ok', project })
  },
  onRemotePublishFailed: ({ project, revision, error }) => {
    const message = `${project}: preview reflection of ${String(revision).slice(0, 12)} failed: ${error?.message || error}`
    log.warn(message)
    sendMsg({ type: 'daemon-warning', project, warning: 'preview-reflection-failed', message, revision })
  },
})

let lastInvalidSourceOwnerSignature = null

function reportInvalidProjectSourceOwners(ownerMap) {
  const invalid = invalidProjectSourceEnvironmentOwners(ownerMap, CONFIGURED_ENV_NAMES)
  const signature = JSON.stringify(invalid)
  if (!invalid.length) {
    lastInvalidSourceOwnerSignature = null
    return
  }
  if (signature === lastInvalidSourceOwnerSignature) return
  lastInvalidSourceOwnerSignature = signature
  const byOwner = new Map()
  for (const entry of invalid) {
    if (!byOwner.has(entry.owner)) byOwner.set(entry.owner, [])
    byOwner.get(entry.owner).push(entry.sourceDir)
  }
  const known = CONFIGURED_ENV_NAMES.join(', ') || '(none)'
  const detail = [...byOwner.entries()]
    .map(([owner, dirs]) => `${owner} (not configured; known: ${known}): ${dirs.join(', ')}`)
    .join('; ')
  const message = `Project source directories have invalid environment owners and are not being watched by any daemon: ${detail}. Repair ${PROJECT_WORLDS_FILE}.`
  log.error(message)
  sendMsg({
    type: 'daemon-warning',
    warning: 'invalid-project-source-environment-owner',
    severity: 'critical',
    message,
    invalidOwners: invalid,
    knownEnvironments: CONFIGURED_ENV_NAMES,
    file: PROJECT_WORLDS_FILE,
  })
}

function applyProjectWorldOwnership(reason) {
  const projectSourceOwners = readProjectSourceEnvironmentOwners(PROJECT_WORLDS_FILE)
  reportInvalidProjectSourceOwners(projectSourceOwners)
  projects = serverProjects.filter(project => projectBelongsToEnvironment(project, ACTIVE_ENV, projectSourceOwners))
  sourceSync.sync(projects).catch(error => log.error(`project Git sync failed (${reason}): ${error.message}`))
  log.info(`project ownership applied (${reason}): ${projects.length}/${serverProjects.length} projects in ${ACTIVE_ENV}`)
}

async function loadLocallyBoundProjects() {
  return loadBoundProjectMetadata({
    boundProjectNames: () => sourceSync.boundProjectNames(),
    fetchProject: (name, { signal }) => daemonApi('GET', `/api/projects/${encodeURIComponent(name)}`, null, { signal, requireJson: true }),
    waitForMetadataRetry: http2Recovery.waitForMetadataRetry,
    sendWarning: sendMsg,
    log,
  })
}

// Linking is a clone, so the history goes with it. This working copy has been
// receiving that history on every build; the server being linked to has none.
//
// Two calls make a link, and they are not the same operation. Without
// projectMetadata the caller is still deciding — the project may not exist on
// that server yet — so this only ANSWERS whether the directory is already
// linked, and writes nothing. With projectMetadata the caller has just read
// `GET /api/projects/<name>`, which is what makes it true that the destination
// has the project, and only then is there somewhere for history to land.
//
// Offering history used to happen on both calls, so every link sent the bundle
// twice and the first one named a project the server had never heard of.
//
// The offer is a GATE. Skip, asked whether "the adopt usually arrives first" was
// good enough: "the answer is we do not lose data in this fucking app." So the
// link blocks until the destination reports the versions are there, and fails if
// they are not — and because the binding is written only after that answer, a
// failed link leaves nothing behind. A link that half-succeeds and leaves the
// paper starting from version one is the old broken behaviour wearing a success
// message.
// A link may name the server the caller's HTTP calls went to, and the seed push
// goes there. The pushed history is then adopted, and the source binding
// registered, through this daemon's own server (`adopt-shadow-history-ref` and
// `source-bindings-set` below), so a link to any other server pushes and then
// fails with "Project not found". Linking through a daemon to a different
// server is not currently supported; it is refused before anything is pushed or
// bound, naming both servers. Compared by origin, so a trailing slash, host
// case or a spelled-out default port is the same server.
function serverOrigin(value) {
  try { return new URL(value).origin } catch { return String(value) }
}

function assertLinkNamesThisDaemonsServer(project, named) {
  if (!named || serverOrigin(named) === serverOrigin(SERVER)) return
  throw new Error(`${project} was not linked and nothing was pushed: this command names server ${named}, `
    + `but this daemon (environment ${ACTIVE_ENV}, machine ${MACHINE_ID}, socket ${LOCAL_RPC_SOCKET}) serves ${SERVER}. `
    + 'Linking through a daemon to a different server is not currently supported, because adoption and the source binding go through the daemon\'s own server. '
    + `To link to ${named}, run under a daemon that serves it (set TLDA_ENV and TLDA_CONFIG_DIR for that environment).`)
}

// Before an RPC's first write: refuse while this daemon's server is inside a
// quiet window, unless the caller passed the override. The server enforces the
// window on the push itself; this keeps a refused RPC from changing anything.
function daemonQuietWindowPrecheck(operation, project, teaching = {}) {
  return requireServerQuietWindowClear(operation, {
    override: teaching.override === true, target: project, server: `server ${SERVER}`,
    readState: async () => (await daemonApi('GET', '/api/health'))?.quietWindow,
    log: message => log.warn(message),
  })
}

async function rpcLinkProjectSource({ project, sourceDir, projectMetadata = null, kind = null, remote = null, branch = null, mirrorMode = null, sourceOwner = null, seedBranch = null, seedRevision = 'HEAD', documentRoots = null, forceRebuild = false, acceptContainedServerHistory = false, continueServerSourceHead = false, preflightOnly = false, restore = false, server = null, token = null, teaching = {} }) {
  if (!preflightOnly && (restore || projectMetadata?.name === project)) await daemonQuietWindowPrecheck('relink', project, teaching)
  if (!project || !sourceDir) throw new Error('project and sourceDir are required')
  assertLinkNamesThisDaemonsServer(project, server)
  sourceSync.assertCanBindSource(project, sourceDir, { sourceOwner, documentRoots })
  const courseRefusal = courseItemLinkRefusal({ project, sourceDir, sourceOwner })
  if (courseRefusal) throw new Error(courseRefusal)

  let restoredCheckout = null
  if (restore) {
    if (sourceOwner || seedBranch || seedRevision !== 'HEAD' || forceRebuild || acceptContainedServerHistory || continueServerSourceHead || kind || remote || branch || mirrorMode) {
      throw new Error(`${project}: restore only registers an existing checkout; history, source-owner, remote and rebuild options cannot be combined with it`)
    }
    restoredCheckout = await validateProjectLinkRestore({ project, sourceDir, documentRoots })
    // Read the existing project ourselves, not caller-supplied metadata. The
    // server also checks existence on the write so deletion cannot create it.
    projectMetadata = await daemonApi('GET', `/api/projects/${encodeURIComponent(project)}`)
    if (projectMetadata?.name !== project || projectMetadata.archived || projectMetadata.sourceOwner) {
      throw new Error(`${project}: restore requires an existing active project with its own source checkout`)
    }
  }

  const status = sourceSync.bindingStatus(project, sourceDir)
  if (preflightOnly || projectMetadata?.name !== project) {
    // Nothing to adopt into yet. Report, do not write.
    return { linked: false, alreadyLinked: status.alreadyLinked, sourceDir: status.sourceDir }
  }

  let auditedHeads = null
  if (!status.alreadyLinked && !restore) {
    let serverHistoryContained = false
    if (continueServerSourceHead && acceptContainedServerHistory) {
      throw new Error(`${project} was not linked: continueServerSourceHead and acceptContainedServerHistory are different audits; name one`)
    }
    if (continueServerSourceHead) {
      // The audit for a project whose server history is not in the checkout.
      // `/history/shadow` lists build snapshots and whatever history the
      // project was seeded with, never source revisions, so a checkout can
      // continue the project's sources without containing any of it; a book
      // item seeded with its whole course repository is the ordinary case.
      // The continuity the first settle needs is the accepted source head:
      // `publishBuildInstance` publishes only a revision that descends from
      // it. When the link head does, no history is adopted; the binding still
      // submits, and later builds add to the server's history as usual. Roots
      // are required and must be the project's declared ones, because a link
      // without them discovers every document in the tree.
      //
      // The audit is held to the two commits it checked. `--version` names a
      // commit other than the checkout's, so it is refused rather than audited
      // in place of what the binding will settle; and before binding, both the
      // checkout head and the server head are read again and must not have moved.
      if (seedBranch || seedRevision !== 'HEAD') {
        throw new Error(`${project} was not linked: continuing the server's source head audits the checkout's own HEAD, and this link names ${seedBranch ? `${seedBranch}@` : ''}${seedRevision}`)
      }
      const declared = (projectMetadata.documentRoots || []).map(root => (typeof root === 'string' ? root : root?.path)).filter(Boolean)
      const linking = (documentRoots || []).filter(Boolean)
      if (!declared.length) {
        throw new Error(`${project} was not linked: continuing the server's source head keeps the project's declared document roots, and the server declares none`)
      }
      if (declared.length !== linking.length || declared.some(root => !linking.includes(root))) {
        throw new Error(`${project} was not linked: continuing the server's source head keeps the project's document roots (${declared.join(', ')}), and this link names ${linking.length ? linking.join(', ') : 'none'}`)
      }
      const readServerHead = async () => (await daemonApi('GET', `/api/projects/${encodeURIComponent(project)}/source-head`)).revision
      const serverHead = await readServerHead()
      if (!/^[0-9a-f]{40}$/i.test(String(serverHead || ''))) {
        throw new Error(`${project} was not linked: the server reports no accepted source head to continue (source-head answered ${JSON.stringify(serverHead ?? null)})`)
      }
      const linkHead = await shadowMirror.resolveCommit({ sourceDir, ref: 'HEAD' })
      const relation = await auditServerSourceHead({ project, sourceDir, serverHead, linkHead, mirror: shadowMirror })
      log.info(relation === 'descends'
        ? `${project}: HEAD ${linkHead} descends from the server's accepted source head ${serverHead}; relinking without adopting history (the binding still submits, and later builds add to the server's history)`
        : `${project}: the server's accepted source head ${serverHead} was formed from HEAD ${linkHead} and HEAD carries every accepted file; relinking without adopting history (the binding still submits, and later builds add to the server's history)`)
      auditedHeads = { linkHead, serverHead, readServerHead }
      serverHistoryContained = true
    }
    if (acceptContainedServerHistory) {
      const page = await daemonApi('GET', `/api/projects/${encodeURIComponent(project)}/history/shadow?limit=10000`)
      if (page.page_limited) throw new Error(`${project} was not linked: server history exceeds the containment audit page`)
      const hashes = (page.versions || []).map(version => version.hash)
      if (hashes.length) {
        const containment = await shadowMirror.containsCommits({ sourceDir, hashes })
        if (!containment.ok) {
          throw new Error(`${project} was not linked: local Git history is missing ${containment.missing.length} server version(s), beginning ${containment.missing.slice(0, 3).join(', ')}`)
        }
        // Containment is objects; continuity is ancestry. A fetch alone puts
        // the server versions in this repo without descending from them, and
        // preserving the server head over such a checkout stalls every later
        // settle at WrongHead with no mergeable base. The short-circuit holds
        // only when the link head descends from every server version; anything
        // else fails the link loudly with its recovery (relink without
        // acceptContainedServerHistory to adopt local history), never a
        // silent un-syncable binding.
        const ancestry = await shadowMirror.containsCommitsInHistory({ sourceDir, ref: seedRevision, hashes })
        if (!ancestry.ok) {
          throw new Error(`${project} was not linked: ${ancestry.missing.length} server version(s) are present but not ancestors of ${seedRevision}, beginning ${ancestry.missing.slice(0, 3).join(', ')}; relink without acceptContainedServerHistory to adopt local history`)
        }
        serverHistoryContained = true
        log.info(`${project}: all ${hashes.length} server versions are contained in ${sourceDir}; preserving server history during relink`)
      }
    }
    if (!serverHistoryContained && sourceOwner) {
      const settled = await sourceSync.settleSourceOwner(sourceOwner, { explicitOperation: 'relink', teaching })
      if (!settled?.ok || !settled.revision) {
        throw new Error(`${project} was not linked: source owner ${sourceOwner} did not settle (${settled?.status || 'unknown'})`)
      }
      await seedAndConfirmHistory({
        project,
        log,
        prepareSeed: async () => ({ repositoryDir: sourceDir, head: settled.revision }),
        pushSeed: history => sourceSync.pushHistorySeed(project, history.repositoryDir, history.head, server, token || undefined, true, 'filtered', teaching),
        confirmAdoption: ({ head, ref }, attempt) => sendMsgWithReply({ type: 'adopt-shadow-history-ref', project, head, ref, teaching }, { linkTiming: { kind: 'source-link-adoption', project, revision: head, ref, ...attempt } }),
      })
    } else if (!serverHistoryContained) {
      await seedAndConfirmHistory({
        project,
        log,
        prepareSeed: () => shadowMirror.prepareHistorySeed({ project, sourceDir, seedBranch, seedRevision, documentRoots: documentRoots || [] }),
        // `server` is the one the caller named. It has to be handed over here
        // because the binding that would otherwise carry it is written after
        // adoption is confirmed, which is deliberately later than this push.
        // The per-call `token` rides the same seam for the same reason: a
        // gated-box daemon holds no RW token of its own, and without the
        // caller's credential the seed push prompts and dies. Undefined when
        // the caller named none, so the daemon's own token still governs the
        // ordinary case.
        // Every spec in order; the first result feeds adoption, which takes
        // the filtered head. A second spec is the negotiation prime.
        pushSeed: async history => {
          let first = null
          for (const [index, spec] of historySeedPushSpecs(history).entries()) {
            const pushed = await sourceSync.pushHistorySeed(project, spec.repositoryDir, spec.revision, server, token || undefined, false, index === 0 ? 'filtered' : 'prime', teaching)
            first ??= pushed
          }
          return first
        },
        confirmAdoption: ({ head, ref }, attempt) => sendMsgWithReply({ type: 'adopt-shadow-history-ref', project, head, ref, teaching }, { linkTiming: { kind: 'source-link-adoption', project, revision: head, ref, ...attempt } }),
      })
    }
  }

  // An explicit `documentRoots` argument is the link-time selection and the
  // only root input this path reads: `project link --root` and a book item
  // pass the roots they are creating before the server knows them. After the
  // link the branch is the project, and nothing here re-reads a stored list.
  const effectiveRoots = Array.isArray(documentRoots) ? documentRoots : null
  if (restore) {
    projectMetadata = await daemonApi('POST', '/api/projects', {
      name: project, restore: true, documentRoots: effectiveRoots,
    })
    if (projectMetadata?.restored !== true) throw new Error(`${project}: the server did not acknowledge registration-only restore (restored=${JSON.stringify(projectMetadata?.restored ?? null)}); no local binding was registered`)
  }
  if (auditedHeads) {
    const serverHead = await auditedHeads.readServerHead()
    const linkHead = await shadowMirror.resolveCommit({ sourceDir, ref: 'HEAD' })
    if (linkHead !== auditedHeads.linkHead || serverHead !== auditedHeads.serverHead) {
      throw new Error(`${project} was not linked: ${linkHead !== auditedHeads.linkHead ? `the checkout's HEAD moved from ${auditedHeads.linkHead} to ${linkHead}` : `the server's accepted source head moved from ${auditedHeads.serverHead} to ${serverHead}`} after the audit; link again to audit the new state`)
    }
  }
  const result = sourceSync.bindSource(project, sourceDir, {
    // `branch` is the remote branch the poller follows; without it the
    // binding falls back to `main` whatever branch the link pushed.
    ...(!restore ? { kind, remote, branch: branch || undefined, mirrorMode, sourceOwner } : {}),
    // Only when the caller named one. Absent, the binding carries no server and
    // the manager falls back to the daemon's, which is every ordinary link.
    ...(server ? { server } : {}),
    ...(effectiveRoots ? { documentRoots: effectiveRoots } : {}),
  })
  try {
    const registration = await sendMsgWithReply({
      type: 'source-bindings-set',
      source_bindings: sourceSync.bindingRecords(),
    }, { linkTiming: { kind: 'source-link-binding-registration', project } })
    if (!registration?.ok) throw new Error('server did not confirm source binding registration')
  } catch (error) {
    if (result.linked) sourceSync.unbindSource(project, sourceDir)
    if (restore) throw new Error(`${project}: document roots were declared, but checkout registration was not confirmed (${error.message}); ${result.linked ? 'the new local binding was removed' : 'the existing local binding remains'}`)
    throw new Error(`${project} was not linked: its source binding could not be registered (${error.message})`)
  }
  serverProjects = [...serverProjects.filter(item => item.name !== project), projectMetadata]
  // A restore registers the existing location only. Ordinary later sync and
  // branch refusals stay unchanged; this call must not start a recovery/settle.
  if (restore) return { ...result, restored: true, branch: restoredCheckout.branch, documentRoots: effectiveRoots }
  // The full list, not just the new link: sync() starts every locally-bound
  // record now, and warns for whatever the passed list omits. Passing only the
  // new project would cry missing-metadata for every other binding on the box.
  if (!sourceOwner) void sourceSync.sync(serverProjects)
    .catch(error => log.error(`project Git sync failed (local-source-link): ${error.message}`))
  // Stand the checkout on its work branch, BEFORE the first submit.
  //
  // Nothing did this, and it is the whole reason linking produced a checkout
  // that never synced cleanly: the daemon commits to `tlda/<project>` and the
  // author was left on whatever they linked from, so their own branch never
  // moved and their tree was dirty against it from the first edit onward.
  //
  // Reported rather than thrown. A checkout that could not be moved is still
  // linked and still has its history on the server; failing the link would be a
  // worse outcome than a link that says which branch to check out.
  const workBranch = sourceOwner
    ? { ok: true, status: 'owned-by', project: sourceOwner }
    // A LINK NO LONGER REWRITES THE CHECKOUT'S BRANCH.
    //
    // This used to pass `refilter: !status.alreadyLinked`, so a first link whose checkout already
    // stood on `tlda/<project>` had its branch rewritten to the project's closure. Measured on a
    // 538-file course worktree: 538 tracked files became 13, with the other 525 left untracked
    // on disk. A branch rewritten to one root's closure cannot merge with another branch of the
    // same repository, which is what a branch per item is for.
    //
    // Neither path rewrites it now: the not-on-the-branch path in `standOnWorkBranch` stopped
    // filtering too, so a link moves a checkout to its work branch and leaves its tree alone.
    : await sourceSync.standOnWorkBranch(project)
      .catch(error => ({ ok: false, status: 'error', reason: error.message }))
  if (!workBranch.ok) log.warn?.(`${project}: linked, but this checkout is not on its work branch — ${workBranch.reason || workBranch.status}`)
  // The caller's server and token ride the same one-shot seam as the seed
  // push above: the proposal push remote is otherwise fixed at sync
  // `initialize` from the daemon's values. The submit path builds the
  // credential as a URL argument, never a stored remote; when the caller
  // names nothing the daemon's values still govern.
  const submission = await sourceSync.submit(project, {
    forceRebuild,
    explicitOperation: 'relink', teaching,
    ...(server ? { serverOverride: server } : {}),
    ...(token ? { tokenOverride: token } : {}),
  })
  applyProjectWorldOwnership('local-source-link')
  return { ...result, workBranch, submission }
}

async function rpcRelineProjectSource({ project, onto, apply = false, teaching = {} }) {
  if (!project) throw new Error('project is required')
  // Moving a project's branch is a teaching operation, as a relink is.
  if (apply) await daemonQuietWindowPrecheck('reline', project, teaching)
  return sourceSync.reline(project, { onto, apply: apply === true })
}

async function rpcUnlinkProjectSource({ project, sourceDir }) {
  if (!project) throw new Error('project is required')
  const result = sourceSync.unbindSource(project, sourceDir)
  const registration = await sendMsgWithReply({
    type: 'source-bindings-set',
    source_bindings: sourceSync.bindingRecords(),
  })
  if (!registration?.ok) throw new Error('server did not confirm source binding registration')
  applyProjectWorldOwnership('local-source-unlink')
  return result
}

async function rpcRenameProjectDirectory({ project, directoryName, destinationDir = null, expectedSourceDir, bindingId }) {
  const current = sourceSync.getSourceDir(project)
  const binding = sourceSync.bindingRecords().find(item => item.project === project)
  if (!current || current !== expectedSourceDir || binding?.bindingId !== bindingId) {
    throw new Error(`${project}: checkout binding changed (expected ${expectedSourceDir}, current ${current || 'unbound'}, bindingId ${binding?.bindingId || 'none'}); read GET /api/projects/${encodeURIComponent(project)}/directory or retry \`tlda project rename ${project} --dir ...\` with the current binding`)
  }
  const onMoved = prepareProjectAgentDirectoryMove({
    sourceDir: current,
    directoryName,
    destinationDir,
    envName: ACTIVE_ENV,
    mintStore,
    permissionLedger,
    projectWorldsFile: PROJECT_WORLDS_FILE,
  })
  const result = await sourceSync.renameDirectory(project, directoryName, { onMoved, destinationDir })
  try {
    const registration = await sendMsgWithReply({ type: 'source-bindings-set', source_bindings: sourceSync.bindingRecords() })
    if (!registration?.ok) throw new Error('server did not confirm the updated binding')
  } catch (error) {
    throw new Error(`${project}: directory is now ${result.sourceDir} and its local binding and watcher were updated, but server registration failed: ${error.message}. Read GET /api/projects/${encodeURIComponent(project)}/directory before another rename.`)
  }
  return result
}

// The daemon side of a project rename (`POST /api/projects/:name/rename`
// phase 2). The server has already moved the project; this moves the
// checkout's refs, branch, remote and binding key to the new name, and a
// course item's `_projects/<old>` directory to `_projects/<new>`, then
// registers the binding again. Each part reads the checkout first, so the
// server re-sends the same request after any stop.
async function rpcRenameProjectName({ project, newName, expectedSourceDir, bindingId }) {
  if (!project || !newName || !expectedSourceDir || !bindingId) throw new Error('project, newName, expectedSourceDir and bindingId are required')
  const binding = sourceSync.bindingRecords().find(item => item.project === project)
    || sourceSync.bindingRecords().find(item => item.project === newName)
  // A course item's directory carries its name; a re-run after the directory
  // moved finds it at `_projects/<new>`.
  const courseItem = path.basename(path.dirname(expectedSourceDir)) === '_projects' && path.basename(expectedSourceDir) === project
  const movedDir = courseItem ? path.join(path.dirname(expectedSourceDir), newName) : null
  if (!binding || binding.bindingId !== bindingId || (binding.sourceDir !== expectedSourceDir && binding.sourceDir !== movedDir)) {
    throw new Error(`${project} → ${newName} refused, nothing changed: expected binding ${bindingId} at ${expectedSourceDir}; this machine has ${binding ? `${binding.project} → ${binding.sourceDir} (binding ${binding.bindingId})` : `no binding for ${project} or ${newName}`}`)
  }
  const result = await sourceSync.renameProjectName(project, newName, { bookItem: courseItem })
  let directory = null
  if (courseItem && sourceSync.getSourceDir(newName) === expectedSourceDir) {
    const onMoved = prepareProjectAgentDirectoryMove({
      sourceDir: expectedSourceDir, directoryName: newName, destinationDir: null,
      envName: ACTIVE_ENV, mintStore, permissionLedger, projectWorldsFile: PROJECT_WORLDS_FILE,
    })
    try { directory = await sourceSync.renameDirectory(newName, newName, { onMoved }) }
    catch (error) { throw new Error(`${project} → ${newName}: the checkout's refs and binding carry ${newName}, but its directory ${expectedSourceDir} was not moved to ${movedDir}: ${error.message}`, { cause: error }) }
  }
  try {
    const registration = await sendMsgWithReply({ type: 'source-bindings-set', source_bindings: sourceSync.bindingRecords() })
    if (!registration?.ok) throw new Error(`the server answered ${JSON.stringify(registration)}`)
  } catch (error) {
    throw new Error(`${project} → ${newName}: the checkout is renamed${directory ? ` and at ${directory.sourceDir}` : ''}, but the server did not confirm the binding: ${error.message}`, { cause: error })
  }
  return { ...result, sourceDir: sourceSync.getSourceDir(newName), directory }
}

async function rpcRebuildProject({ project, teaching = {} }) {
  await daemonQuietWindowPrecheck('rebuild', project, teaching)
  return rebuildLinkedProject(sourceSync, project, teaching)
}

// Republish a revision the project's repository already holds. `project-rebuild`
// publishes the working tree, so it cannot be used on a checkout somebody else
// is editing; this one reads the commit from the object database and leaves the
// tree, the branch and the binding alone.
async function rpcPublishProjectRevision({ project, revision, teaching = {} }) {
  await daemonQuietWindowPrecheck('base-propagation', project, teaching)
  if (!project) throw new Error('project is required')
  if (!revision) throw new Error('revision is required')
  return sourceSync.publishRevision(project, revision, teaching)
}

fs.watchFile(PROJECT_WORLDS_FILE, { interval: 500 }, () => applyProjectWorldOwnership('registry-change'))

const localArtifacts = createLocalArtifacts({
  getServerUrl: () => getDaemonStoreUrl(),
  getFleetServerUrl: () => getDaemonFleetServerUrl(),
  resolveAgentCwd: agentId => permissionLedger.get(agentId)?.cwd || jsonlIngestor.nativeSubagentCwd(agentId),
})

const shadowMirror = createShadowMirror({
  getSourceDir: project => sourceSync.getSourceDir(project),
  log,
})

// Bots are independent, launchd-owned services configured in bots.yaml — the
// daemon no longer manages them (see getManagedBots / bots.yaml).

// ---------- terminal RPC facades ----------

function checkSession(session) {
  return terminalRpc.checkSession(session)
}

async function tmux(...args) {
  return terminalRpc.tmux(...args)
}

async function rpcListSessions() {
  return terminalRpc.listSessions()
}

async function gooseKickSend(args) {
  return terminalRpc.gooseKickSend(args)
}

async function rpcCheckAlive(args) {
  return terminalRpc.checkAlive(args)
}

// Step 3 of the notification proposal. The server tells this daemon what it
// observed on its own socket to one of our agents' MCPs — "this is your machine,
// look into it". It carries no remedy and no text to deliver, which is the whole
// point: choosing the remedy is this daemon's job and delivering the
// notification is nobody's job but the channel's.
//
// **This is now where the remedy is chosen**, and it had to become so in the
// same change that deleted the sideband: until that deletion the old path acted
// and this one only recorded, because two live remedies would mean restarting
// agents that are running perfectly well. Delete the old path without this and
// nothing acts at all — a wedged MCP would be observed, recorded, and left
// wedged.
//
// The two jobs, and there are only two. Skip, 14:07:25: "No process. Make one
// unresponsive process. Fucking fix it. Right? Have you tried turning it off and
// turning it back on again, basically."
//
//   no process            -> make one            (wake)
//   process, no channel   -> suggest an explicit restart in the live session
//   explicit refusal      -> nothing             (not a liveness fault)
//
// Both actions are idempotent, which is why the server keeps no memory of having
// reported: a process that is already there makes `wake` a no-op, and
// hibernate-and-wake loses nothing — "it's just a blip in the agent's running
// process." `suggest-restart` is the exception this paragraph used to miss: a
// typed notice is a turn, not a no-op, so repeating it re-interrupts an agent
// that is already told. That repeat is gated on a per-agent cooldown below.
//
// It delivers nothing. There is no text in the message and none is constructed
// here: the agent comes up, calls `login()`, and the SERVER hands over the mail.
// That is the whole reason the daemon is out of the notification path.

// Last suggest-restart notice typed per agent id (ms epoch). In-memory by
// design: a daemon restart clears it, and one extra notice per agent after a
// restart is the bounded worst case.
const lastSuggestRestartByAgent = new Map()
// Consecutive no-op remedies for channel-gap symptoms per agent id (see
// daemon/channel-unreachable.mjs). In-memory by design, same as the suggest
// cooldown above: a daemon restart clears it, and the bounded worst case is
// a continuing gap re-firing after two more symptoms.
const channelGapByAgent = new Map()
// Notification wakes refused at the agent cap, served when a slot frees
// (daemon/deferred-notification-wakes.mjs). In memory, like the maps above.
const deferredWakes = createDeferredNotificationWakes({
  census: () => launchCap.census(),
  wake: agentId => rpcWake({ fleet_id: agentId, agent_id: agentId }, { cause: DEFERRED_WAKE_CAUSE }),
  sessionOf: agentId => mintStore.resolve(agentId)?.processState?.tmux_session || null,
  maxAgeMs: () => getNotificationWakeMaxAgeMs(),
  log: message => log.warn(`[notification-symptom] ${message}`),
})
// A census every 30 s while a wake is waiting; nothing at all otherwise.
const DEFERRED_WAKE_CENSUS_MS = 30_000
setInterval(() => {
  if (!deferredWakes.size()) return
  deferredWakes.serve().catch(error => log.warn(`[notification-symptom] deferred notification wakes: census failed: ${error?.message || error}`))
}, DEFERRED_WAKE_CENSUS_MS).unref?.()
async function rpcNotificationSymptom({ agent_id, symptom, observed_at, detail, trace_id }) {
  if (!agent_id) throw new Error('missing agent_id')
  if (!symptom) throw new Error('missing symptom')
  log.warn(`[notification-symptom] ${agent_id}: ${symptom}` +
    `${observed_at ? ` observed_at=${observed_at}` : ''}` +
    `${detail?.reason ? ` reason=${detail.reason}` : ''}` +
    `${detail?.deadline_ms ? ` deadline_ms=${detail.deadline_ms}` : ''}`)

  // Whether to act at all. `null` means record and stop — a refusal (the MCP
  // answered, so nothing on this machine is wrong) or a symptom this daemon does
  // not recognise, which must never be guessed into a restart.
  if (!actionForSymptom(symptom)) {
    // A refusal is the MCP answering, so whatever gap was counted is over.
    // An unrecognised symptom is not evidence either way and leaves the
    // count alone.
    if (symptom === 'channel-refused') clearChannelGap(channelGapByAgent, agent_id)
    return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null }
  }

  // An old notice does not justify starting a process. The agent's mail is
  // already in its inbox and the server hands it over at login, so a stale wake
  // buys nothing, and a backlog of them is a wake storm with a delay on it.
  const wakeMaxAgeMs = getNotificationWakeMaxAgeMs()
  if (notificationIsStale(observed_at, Date.now(), wakeMaxAgeMs)) {
    log.warn(`[notification-symptom] ${agent_id}: ${symptom} -> not acted (observed_at ${observed_at} older than ${Math.round(wakeMaxAgeMs / 60000)}m)`)
    return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null, stale: true }
  }

  // A suggest-restart is a typed turn, not a no-op: repeating it faster than
  // the agent can act re-interrupts an agent that is already told. The server
  // reports channel-silent in bursts under load, so without this gate every
  // burst types a notice into every slow pane. Daemon restart clears the map;
  // worst case is one extra notice per agent after a restart.
  if (actionForSymptom(symptom) === 'suggest-restart') {
    const cooldownMs = getSuggestRestartCooldownMs()
    const lastSuggestMs = lastSuggestRestartByAgent.get(agent_id) || 0
    if (!suggestRestartDue(lastSuggestMs, Date.now(), cooldownMs)) {
      const agoMin = Math.round((Date.now() - lastSuggestMs) / 60000)
      log.warn(`[notification-symptom] ${agent_id}: ${symptom} -> not acted (suggest-restart on cooldown, last suggest ${agoMin}m ago)`)
      return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null, cooldown: true }
    }
    lastSuggestRestartByAgent.set(agent_id, Date.now())
  }

  if (actionForSymptom(symptom) === 'ensure-process' && deferredWakes.has(agent_id)) {
    log.warn(`[notification-symptom] ${agent_id}: ${symptom} -> not acted (its wake is deferred until a slot frees)`)
    return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null, deferred: true }
  }

  try {
    // `ensure-process` converges by being a no-op when the process is already
    // there, and that no-op is the overwhelmingly common outcome for
    // `no-channel`: the agent is sitting in a live tmux session and it is the
    // SOCKET that is gone, not the process. `wakeMint` returns
    // `{ alreadyAlive: true }` and logs nothing, so the log showed 42
    // `no-channel` lines for one agent on 2026-08-27 with no record beside any
    // of them of what this machine did about it — reading as a daemon that
    // ignored the report rather than one whose remedy did not apply.
    //
    // Saying so is not a change of remedy. Whether a live process with no
    // channel should escalate past `ensure-process` is a behaviour question and
    // belongs to docs/notifications-and-liveness.md §"What is not settled".
    let wakeResult = null
    const performed = await performNotificationSymptomAction({
      symptom,
      ensureProcess: async () => { wakeResult = await rpcWake({ fleet_id: agent_id, agent_id }, { cause: `notification with no reader (${symptom})` }); return wakeResult },
      suggestRestart: () => terminalRpc.notifyConnectionDisconnected({ agent_id }),
    })
    if (performed) {
      log.warn(`[notification-symptom] ${agent_id}: ${symptom} -> ${performed}`
        + (performed === 'wake' ? ` (${wakeResult?.alreadyAlive ? 'no-op: process already alive' : 'started a process'}`
          + `${wakeResult?.incomplete ? `, but it will not log in: ${wakeResult.incomplete}` : ''})` : ''))
      if (performed === 'wake' && wakeResult?.alreadyAlive) {
        // The gap signature: a live process with no usable channel, and the
        // notification that prompted this report went nowhere. A lone one is
        // a reconnect window; a repeat is emitted so the silence ends here.
        // The remedy is unchanged — still a no-op, correctly — only the
        // visibility is new.
        const gap = noteChannelGapNoOp(channelGapByAgent, agent_id, Date.now())
        if (gap.emit) {
          const since = new Date(gap.sinceMs).toISOString()
          log.warn(`[notification-symptom] ${agent_id}: ${symptom} sustained: live process, no channel (${gap.count} consecutive since ${since})`)
          sendMsg({
            type: 'channel-unreachable',
            agent_id,
            symptom,
            consecutive: gap.count,
            since,
            observed_at: observed_at || null,
            trace_id: trace_id || null,
          })
        }
      } else {
        // A started process, or a socket that exists (suggest-restart runs
        // only for channel-silent), ends any counted gap.
        clearChannelGap(channelGapByAgent, agent_id)
      }
    }
    return { ok: true, agent_id, symptom, recorded: true, acted: true, action: performed, already_alive: wakeResult?.alreadyAlive ?? null }
  } catch (e) {
    // Reported, not thrown, and NOT death. The server is not waiting on this and
    // decides nothing from it; a remedy that failed is this machine's problem to
    // show in its own log, and the next symptom report will try again because
    // both actions converge. See AGENTS.md §"DEATH IS A FLAG IN THE DATABASE".
    log.warn(`[notification-symptom] ${agent_id}: remedy failed: ${e?.message || e}`)
    if (e?.code === 'cap-refused' && actionForSymptom(symptom) === 'ensure-process') {
      deferredWakes.defer(agent_id, { observedAt: observed_at || null })
      return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null, deferred: true }
    }
    return { ok: false, agent_id, symptom, recorded: true, acted: false, error: e?.message || String(e) }
  }
}

let gooseSupervisor
let agySupervisor
const alivenessCache = new Map()

function statusProcessBinding(row) {
  return row ? {
    id: row.id,
    daemonKey: row.daemonKey,
    friendly_name: row.friendlyName,
    tmux_session: row.tmuxSession,
    session_id: row.sessionId,
    runtimeKind: row.sessionKind,
    metadata: { kind: row.sessionKind, model: row.model },
  } : null
}

const agentStatus = createAgentStatus({
  tmuxArgs: TMUX_ARGS,
  sendMsg,
  log,
  listSessions: rpcListSessions,
  getAgents: () => permissionLedger.listProcessBindingSummaries()
    .filter(row => row.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}`)
    .map(statusProcessBinding),
  getAgent: agentId => statusProcessBinding(permissionLedger.getProcessBindingSummary(agentId, `${MACHINE_ID}:${ACTIVE_ENV}`)),
  harnessForAgent: harnessRuntime.harnessForAgent,
  isConnected: () => _serverReady && brokerLink.connected,
  statusScanMs: getStatusScanMs(),
  getAdmit: () => admitEvidence,
  // Each harness answers for the store it actually reads. The JSONL ingestor
  // watches Claude sessions only, so asking it about an agy agent returns an
  // unbound hold and no agy agent could ever present idle evidence.
  getTranscriptEvidence: agentId => agySupervisor && isAgyAgent(agentId)
    ? agySupervisor.inspectIdleEvidence(agentId)
    : jsonlIngestor.inspectIdleEvidence(agentId),
  // Claude sessions only: agy has no harness background tasks to read.
  getBackgroundWork: (agentId, nowMs) => agySupervisor && isAgyAgent(agentId)
    ? null
    : jsonlIngestor.inspectBackgroundWork(agentId, nowMs),
})

function isAgyAgent(agentId) {
  return permissionLedger.getProcessBindingSummary(agentId, `${MACHINE_ID}:${ACTIVE_ENV}`)?.sessionKind === 'agy'
}

// Process liveness: the daemon decides, the server writes down. Every bound
// session is checked, armed or not — bots included — against one tmux probe
// per sweep. Transitions emit `process-liveness`; steady state is silent.
const agentLiveness = createAgentLiveness({
  log,
  sendMsg,
  getBindings: () => permissionLedger.listProcessBindingSummaries()
    .filter(row => row.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}`)
    .map(row => ({ id: row.id, tmuxSession: row.tmuxSession })),
  checkProcesses: async bindings => {
    const observed = new Map()
    const { probed, names } = await listRunningSessionNames({ tmuxSocket: TMUX_SOCKET })
    if (!probed) return observed
    const running = new Set(names || [])
    for (const binding of bindings) {
      if (!binding.tmuxSession) {
        observed.set(binding.id, LIVENESS_PROCESS.UNKNOWN)
        continue
      }
      observed.set(binding.id, running.has(binding.tmuxSession) ? LIVENESS_PROCESS.ALIVE : LIVENESS_PROCESS.DEAD)
    }
    return observed
  },
  getAdmit: () => admitEvidence,
  getLaunchMetadata: agentId => launchMetadataForAgent(agentId),
})

// One input path for all status evidence. The probe, transcript tails and
// pane scans admit envelopes; the machines decide; the server is told
// verdicts. Hook and harness-event sources join the same function later.
const admitEvidence = createEvidenceAdmission({ liveness: agentLiveness, activity: agentStatus, log })

// Evidence forwarded from elsewhere: hook bodies the server routes here
// without reading, and server-observed acts (chat, delegate sends). Only
// bound agents are admitted; anything else declines with a reason.
const remoteEvidence = createRemoteEvidence({
  log,
  admit: admitEvidence,
  isBound: agentId => Boolean(permissionLedger.getProcessBindingSummary(agentId, `${MACHINE_ID}:${ACTIVE_ENV}`)),
})

const promptPlan = createPromptPlan({
  tmuxArgs: TMUX_ARGS,
  log,
  sendMsg,
  getAgents: currentJsonlBindingAgents,
  isArmed: agentStatus.isArmed,
  hasActiveTerminalWatch: tmuxSession => terminalRpc?.hasActiveWatch(tmuxSession),
  autoAcceptPrompt: (tmuxSession, reason, acceptKey) => terminalRpc.autoAcceptPrompt(tmuxSession, reason, acceptKey),
})

// Muse serve-mode send routing: serve-bound muse agents take the MSP turn
// path over the bridge socket; every other agent keeps the pty/tmux path.
// The adapter returns null for agents it does not own — never a silent
// fallback — and throws an exact protocol-limitation error when its owner is
// down. Lookup goes through the ledger row (same derivation the reconciler
// feeds the ingestor), never an inferred harness.
const resolveMuseServeSend = createMuseServeSend({
  resolveAgent: ({ agentId } = {}) => {
    const row = agentId ? permissionLedger.get(agentId) : null
    if (!row || row.daemonKey !== `${MACHINE_ID}:${ACTIVE_ENV}`) return null
    if (!row.tmuxSession) return null
    return {
      id: row.id,
      tmux_session: row.tmuxSession,
      metadata: { kind: row.sessionKind, model: row.model },
    }
  },
  log,
})

terminalRpc = createTerminalRpc({
  tmuxArgs: TMUX_ARGS,
  log,
  sendMsg,
  resolveMuseServeSend,
  // A kill reaches past the binding only to sessions whose processes are
  // observed carrying the agent's fleet id (terminal-rpc observedExtraSessions).
  observeSessionOwner: async ({ tmuxSession }) => {
    const state = await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })
    return state.probed && state.runtime ? { fleetId: state.fleetId || null, daemonKey: state.daemonKey || null } : null
  },
  guardAutomaticHibernation: async ({ agentId, tmuxSession, thresholdSeconds }) => {
    const hold = (reason, detail = {}) => ({ held: true, reason, observedAtMs: Date.now(), ...detail })
    if (!_serverReady) return hold('transport-reconciling')
    const transport = transportProgress.inspect()
    if (!transport.usable) return hold(transport.reason, { transport })
    const process = await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })
    // A harness that exited and left its pane at a bare shell is already down.
    // Launches never replace a live pane, so without this the session sits
    // forever: every wake fails on it and every hibernation holds
    // (classroom-deputy-sol, 2026-12-05: 125 failed wakes in one night).
    if (process.probed && !process.runtime && process.shellOnly) {
      return { held: false, reason: 'shell-only-session', observedAtMs: Date.now() }
    }
    if (!process.probed || !process.runtime) return hold('working-process-unconfirmed')
    const activity = await agentStatus.inspectIdle(agentId, thresholdSeconds, tmuxSession)
    if (activity.held) return activity
    const latestTransport = transportProgress.inspect()
    if (!_serverReady || !latestTransport.usable) return hold(latestTransport.reason, { transport: latestTransport })
    return activity
  },
  detectPrompt: promptPlan.detectPrompt,
  stripAnsi: promptPlan.stripAnsi,
  promptCooldowns: promptPlan.promptCooldowns,
  surfacedPrompts: promptPlan.surfacedPrompts,
  alivenessCache,
  thinkingSpinnerRe: THINKING_SPINNER_RE,
  interruptHintRe: INTERRUPT_HINT_RE,
  thinkingScanLines: THINKING_SCAN_LINES,
  terminalSizePollMs: TERMINAL_SIZE_POLL_MS,
  terminalInputAllowed: TERMINAL_INPUT_ALLOWED,
  decideTerminalWatchExit,
  resolveAgentRoute,
  onArmAgent: agentStatus.armAgent,
  onArmBySession: agentStatus.armBySession,
  onSessionInventoryChanged: reason => agentStatus.scanStatus(reason),
  onSessionKilled: agentId => agentLiveness.noteSessionKilled(agentId),
  onPlanModeSeen: promptPlan.scheduleCheckForPlanModePrompt,
  onPlanModeGone: promptPlan.clearPlanMode,
  hasPlanMode: promptPlan.hasPlanMode,
  validateTmuxOwner: ({ agentId, sessionId, tmuxSession }) => {
    const row = permissionLedger.get(agentId)
    if (!row) throw new Error(`tmux endpoint ownership rejected: no daemon ledger row for ${agentId}`)
    if (sessionId && row.sessionId && row.sessionId !== sessionId) {
      throw new Error(`tmux endpoint ownership rejected for ${agentId}: session ${sessionId} does not match ${row.sessionId}`)
    }
    if (!row.tmuxSession) throw new Error(`tmux endpoint ownership rejected: no tmux session recorded for ${agentId}`)
    if (row.tmuxSession !== tmuxSession) {
      throw new Error(`tmux endpoint ownership rejected for ${agentId}: tmux ${tmuxSession} does not match ${row.tmuxSession}`)
    }
    return true
  },
  resolveTerminalAgent: ({ agentId }) => (
    (() => {
      const row = permissionLedger.get(agentId)
      return row?.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}` ? row : null
    })()
  ),
  // F2 mint-row kill fallback: when no ledger binding exists, kill-session
  // resolves the target from the durable mint row. Ownership is checked
  // against the row's own daemon_key at the kill site.
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  resolveMintSession: ({ agentId }) => {
    if (!agentId) return null
    const facts = mintStore.getByFleetId(agentId)
    const state = facts?.processState
    if (!state || typeof state !== 'object') return null
    return {
      tmuxSession: state.tmux_session || null,
      daemonKey: state.daemon_key || null,
      sessionId: facts?.sessionId || state.session_id || null,
      mintId: facts?.mintId || state.mint_id || null,
      harness: state.harness || facts?.launchRecipe?.kind || null,
    }
  },
})

gooseSupervisor = createGooseSupervisor({
  transcriptPathAllowed: jsonlIngestor.transcriptPathAllowed,
  tmuxArgs: TMUX_ARGS,
  log,
  getAgents: currentJsonlBindingAgents,
  harnessForAgent: harnessRuntime.harnessForAgent,
  bufferActivity,
  isNoise: base => ACTIVITY_NOISE.has(base),
  sendText: gooseKickSend,
})
agySupervisor = createAgySupervisor({
  observeChild: jsonlIngestor.observeAgyChild,
  sendNativeEvent: event => sendMsg({ type: 'native-subagent-event', ...event }),
  transcriptPathAllowed: jsonlIngestor.transcriptPathAllowed,
  log,
  getAgents: currentJsonlBindingAgents,
  getBindingEpoch: () => _processBindingEpoch,
  bufferActivity,
  indexEntries: entries => sendMsg({ type: 'jsonl-index', entries }),
  submitStatus: envelope => admitEvidence(envelope),
  recordCommand: (agentId, command, workdir) => jsonlIngestor.recordCommand(agentId, command, workdir),
  isNoise: base => ACTIVITY_NOISE.has(base),
})

const agentLauncher = createAgentLauncher({
  onBeforeLaunch: launch => launchCap.reserve('spawn', launch),
  activeEnvName: ACTIVE_ENV,
  configDir: CONFIG_DIR,
  loadDaemonLaunchConfig,
  log,
  machineId: MACHINE_ID,
  permissionLedger,
  sendMsg,
  getProjects: () => projects.map(project => ({
    ...project,
    sourceDir: sourceSync.getSourceDir(project.name),
  })),
  tmux,
  tmuxArgs: TMUX_ARGS,
  tmuxSocket: TMUX_SOCKET,
  // Live session identity resolvers are derived inside the launcher from what
  // harness adapters export. A pending launch has no durable resume identity
  // until its runtime record exists: resolve only the launched runtime's
  // record, never infer identity from the globally newest rollout.
})

const mintStore = new MintStore(path.join(CONFIG_DIR, 'daemon-mints.sqlite'), { defaultEnvName: ACTIVE_ENV })
function stripCompiledPermissionSet(processFact = {}) {
  const { permission_set: _permissionSet, ...rest } = processFact || {}
  return rest
}

async function bindMintSeat(facts, processFact = facts?.processState || {}, createdSource = 'daemon-mint-join') {
  if (!facts?.fleetId) return
  await permissionLedger.set(facts.fleetId, {
    permissionGrant: processFact.permission_grant,
    source: createdSource,
  })
  // No observed session yet: bind the process location WITHOUT a session
  // identity. The liveness machine observes bindings by tmux session, and a
  // grant-only row is invisible to it — without this, unjoined rows are
  // machine-blind and the never-joined sweep (which reads the machine, never
  // probes) stays silent for exactly the class it exists for. Session fields
  // stay null until an observation fills them; every session-reader already
  // gates on sessionId, so the location alone changes no routing.
  if (!facts.sessionId) {
    if (!processFact.tmux_session) return
    permissionLedger.setSessionSync(facts.fleetId, {
      sessionKind: processFact.harness,
      tmuxSession: processFact.tmux_session,
      model: processFact.model,
      machineId: MACHINE_ID,
      envName: ACTIVE_ENV,
      daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
      cwd: processFact.cwd,
      friendlyName: facts.friendlyName,
    })
    return
  }
  permissionLedger.setSessionSync(facts.fleetId, {
    sessionId: facts.sessionId,
    sessionKind: processFact.harness,
    // A wake's launch result says where the session is now; the mint row is
    // updated from it only after this bind, and may still name the old path.
    sessionPath: processFact.session_path || facts.sessionPath,
    tmuxSession: processFact.tmux_session,
    model: processFact.model,
    machineId: MACHINE_ID,
    envName: ACTIVE_ENV,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    cwd: processFact.cwd,
    friendlyName: facts.friendlyName,
  })
}

// Route publication for the mint path. `createAgentLauncher` publishes at its
// own launcher level (`emitAgentRoute`, agent-launch.mjs); `launchMintProcess`
// had no equivalent, so a minted agent got a name, a fleet id and a mailbox
// with nothing routable behind it -- `chat()` reported "recipient has no daemon
// route" and `dismiss` answered "No agent found" by name AND by fleet id.
//
// Skip ruled that state out, 2026-08-11 15:45:39 EDT: "it should not be
// possible to have an addressable agent without ... daemon root."
//
// DELIBERATELY OUTSIDE `bindMintSeat`, and this is the part to read before
// moving it. That function is local-only by design: `0cb405f00` stripped
// terminal-capability rotation out of it and a durability guard now asserts its
// body contains no `terminalCapability|daemonApi|sendMsg`. Publishing from
// inside it fires that guard, correctly. This sits at the composition point
// instead -- the daemon's own wiring, where MACHINE_ID, ACTIVE_ENV and sendMsg
// already live -- which mirrors where the other launcher publishes.
//
// Checked before writing it, because the guard reads like it forbids exactly
// this: `bindMintSeat` never contained `sendMsg` at any point, and neither
// `agent-launch/index.mjs` nor `daemon/mint-core.mjs` has ever contained
// `agent-route` in any commit in this repository (`agent-launch.mjs`, the
// positive control, has three). So the guard protects the terminal-capability
// deletion, and the mint path's missing route is a gap rather than a decision.
//
// Called from both seat-binding sites so mint and wake cannot drift apart.
// `facts.fleetId` is guaranteed here and is NOT available when
// `launchMintProcess` returns -- `processState.fleet_id` is still null at that
// point, which is why this is not at the launch call sites.
function launchMetadataForAgent(agentId, factsOverride = null) {
  const facts = factsOverride || (agentId ? mintStore.getByFleetId(agentId) : null)
  const ledgerGrant = agentId ? (permissionLedger.get(agentId)?.permissionGrant || null) : null
  if (!facts?.launchRecipe && !ledgerGrant) return null
  return launchMetadataFromRecipe(facts?.launchRecipe || {}, { permissionGrant: ledgerGrant })
}

async function bindMintSeatAndPublishRoute(facts, processFact, createdSource) {
  await bindMintSeat(facts, processFact, createdSource)
  if (!facts?.fleetId) return
  const launchMeta = launchMetadataForAgent(facts.fleetId, facts)
  await bindAgentRoute({
    agentId: facts.fleetId,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    submit: async payload => sendMsg({ type: 'agent-route', ...payload, ...(launchMeta ? { launch_metadata: launchMeta } : {}) }),
  })
}

async function mintProcessAlive(facts) {
  const tmuxSession = facts?.processState?.tmux_session
  if (!tmuxSession) return false
  // A session the ledger binds to other identities and not to this one holds
  // their process, not this mint's. A wake that read it as alive answered
  // "already awake" for an agent with no process.
  if (sessionBoundOnlyToOthers(tmuxSession, facts.fleetId)) return false
  return (await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })).runtime
}

function sessionBoundOnlyToOthers(tmuxSession, fleetId) {
  if (!fleetId) return false
  const owners = permissionLedger.listProcessBindingSummaries()
    .filter(row => row.tmuxSession === tmuxSession && row.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}`)
  return owners.length > 0 && !owners.some(row => row.id === fleetId)
}

// The same probe, but reporting whether it managed to look. `mintProcessAlive`
// folds "no runtime" and "could not tell" into one `false`, which is right for a
// caller that will retry and wrong for one that is about to retire an identity.
async function mintProcessConfirmedDead(facts) {
  const tmuxSession = facts?.processState?.tmux_session
  if (!tmuxSession) return true
  return sessionConfirmedDead(await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET }))
}

// P1 never-joined sweep state: (mint_id, verdict) pairs emitted this daemon
// lifetime. Spares re-sends only — server admission is durably idempotent,
// so a restart re-emitting is harmless (acknowledged without re-notice).
const neverJoinedEmitted = new Set()

async function examineOneNeverJoinedRow(facts, source, liveSessionSet = null) {
  // Precondition repair, once per row: rows bound before the sessionless
  // location bind carry a grant-only ledger row the machine cannot observe.
  // Completing the binding is what makes the machine reading below exist;
  // without it the sweep would stay silent for stranded rows forever. Local
  // only — no route publication; the row is unjoined and nothing routes to it.
  if (facts?.fleetId && facts?.processState?.tmux_session) {
    try {
      const binding = permissionLedger.get(facts.fleetId)
      if (binding && !binding.tmuxSession) {
        await bindMintSeat(facts, facts.processState, 'daemon-sweep-rebind')
      }
    } catch (error) {
      // A failed repair defers, never misleads: the row is re-examined (and
      // the repair retried) on the next sweep, and a failed bind must not
      // read as an examined row.
      log.warn(`never-joined rebind failed for ${facts.mintId}: ${error?.message || error}`)
    }
  }
  // The resolver is derived the same way as the wake repair path: an unjoined
  // row's late transcript is found by the same adapter that would have found
  // it at mint. Single attempt — the sweep itself is the retry loop, which is
  // what keeps a discovery deadline from converting "not yet" into "never".
  const harness = facts?.processState?.harness || null
  const lateResolver = harness ? liveIdentityResolverMap()[harness] || null : null
  return examineNeverJoinedRow({
    facts,
    livenessState: agentId => agentLiveness.stateFor(agentId),
    resolveIdentity: lateResolver ? async row => {
      const tmuxSession = row.processState?.tmux_session || null
      if (liveSessionSet && tmuxSession && !liveSessionSet.has(tmuxSession)) return null
      const full = row.launchRecipe ? row : (mintStore.get(row.mintId) || row)
      return lateResolver({
        agent: {
          id: full.fleetId || null,
          friendly_name: full.friendlyName || null,
          session_id: full.sessionId || full.provisionalSessionId || null,
          cwd: full.processState?.cwd || full.launchRecipe?.cwd || null,
          registered_at: full.createdAt || null,
        },
        tmuxSession,
        tmuxArgs: TMUX_ARGS,
        tmuxSocket: TMUX_SOCKET,
        projectsBase: claudeProjectsBaseForConfig(full.launchRecipe?.config || {}),
        processOwnedOnly: true,
      })
    } : null,
    adoptIdentity: session => daemonMintCore.recordSession(facts.mintId, session),
    emit: msg => sendMsg(msg),
    emitted: neverJoinedEmitted,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    source,
  })
}

async function sweepNeverJoinedMints() {
  let rows = []
  try {
    rows = mintStore.unjoinedOlderThan(neverJoinedCutoffIso())
  } catch (error) {
    log.warn(`never-joined sweep failed to list mints: ${error?.message || error}`)
    return
  }
  let liveSessionSet = null
  try {
    const listed = await listSessionNames({ tmuxSocket: TMUX_SOCKET })
    if (listed.probed) liveSessionSet = new Set(listed.names)
  } catch { /* fallback to per-row probe */ }
  let emitted = 0
  let joined = 0
  for (const facts of rows) {
    try {
      const verdict = await examineOneNeverJoinedRow(facts, 'daemon-never-joined-sweep', liveSessionSet)
      if (verdict === 'absent' || verdict === 'leaked-alive') emitted += 1
      else if (verdict === 'joined') joined += 1
    } catch (error) {
      // One bad row must not abort the sweep for every other unjoined mint.
      log.warn(`never-joined sweep failed for ${facts?.mintId}: ${error?.message || error}`)
    }
  }
  if (emitted || joined) log.info(`never-joined sweep: examined ${rows.length}, emitted ${emitted}, joined ${joined}`)
}

// F3(a) receive leg: the server declared a launch failed. Examine this
// daemon's mint row for that agent now rather than waiting for the sweep —
// subject to the same launch-latency grace (a +4s failure races the spawn,
// and an absent verdict on a process still starting would be a false
// failure). A live process emits the P1 leaked-alive verdict through the
// normal path; nothing else here kills, fails, or retires anything.
async function rpcLaunchFailedServerSide({ agent_id, agentId } = {}) {
  const fleetId = agent_id || agentId
  if (!fleetId) throw new Error('launch-failed-server-side requires agent_id')
  const facts = mintStore.getByFleetId(fleetId)
  if (!facts || facts.joinedAt) return { ok: true, examined: false, verdict: null }
  if ((facts.createdAt || '') >= neverJoinedCutoffIso()) return { ok: true, examined: false, verdict: null, reason: 'within launch-latency grace' }
  // Late-adopt failures propagate out of the examination (a failed bind must
  // not read as a completed join); the sweep will re-examine the row, so a
  // failure here is a deferred examination, not a lost one.
  try {
    const verdict = await examineOneNeverJoinedRow(facts, 'daemon-launch-failed-notice')
    return { ok: true, examined: true, verdict }
  } catch (error) {
    log.warn(`launch-failed-server-side examination failed for ${fleetId}: ${error?.message || error}`)
    return { ok: true, examined: false, verdict: null, reason: 'examination-failed' }
  }
}

// The bounded evidence a partial mint row can be checked against, in the order
// the daemon already trusts it: the seat's own process binding, any binding
// recorded under the same friendly name, and the tmux session the launch recipe
// would have produced. Each entry names a session to look at; none of them is
// itself permission to adopt one.
function partialMintCandidateSessions(facts) {
  const candidates = []
  const add = (tmuxSession, source, binding = null) => {
    if (tmuxSession) candidates.push({ tmuxSession, source, binding })
  }
  if (facts.fleetId) {
    const row = permissionLedger.get(facts.fleetId)
    if (row) add(row.tmuxSession, 'ledger-fleet-id', row)
  }
  if (facts.friendlyName) {
    for (const row of permissionLedger.listProcessBindings()) {
      if (row.friendlyName === facts.friendlyName) add(row.tmuxSession, 'ledger-friendly-name', row)
    }
    add(mintSessionName(facts.friendlyName, facts.mintId), 'launch-recipe-session')
  }
  return candidates
}

function partialMintExpectedIdentity(facts) {
  const recipe = facts.launchRecipe || {}
  return {
    fleetId: facts.fleetId || null,
    mintId: facts.mintId || null,
    sessionId: facts.sessionId || facts.provisionalSessionId || null,
    friendlyName: facts.friendlyName || null,
    cwd: recipe.cwd || null,
    harness: recipe.kind || null,
    model: recipe.modelSpec?.alias || recipe.model || null,
    envName: facts.envName || ACTIVE_ENV,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  }
}

// What the running process says about itself, not what the mint hopes. The
// probe reads FLEET_ID, TLDA_ENV and FLEET_DAEMON_KEY off the runtime's own
// argv; the harness resolver reads the session the process has open, PID-owned
// rather than by launch window; the ledger row supplies the fields neither of
// those carries. A field nobody observed stays null, so it compares as unknown
// instead of as agreement.
async function partialMintObservedIdentity(facts, candidate) {
  // A ledger row speaks for a runtime only while it is the one row bound to it.
  // Two rows naming the same tmux session, or a row whose session is not the
  // one being adopted, is a ledger that has drifted from the box -- and a fleet
  // id taken from it is then a claim about bookkeeping rather than about the
  // process. It is still compared, so it can still refuse; it just stops being
  // able to authorize the adoption by itself.
  const rowsForSession = permissionLedger.listProcessBindings()
    .filter(row => row.tmuxSession && row.tmuxSession === candidate.tmuxSession)
  const binding = candidate.binding || rowsForSession[0] || null
  const ledgerBindsSingleRuntime = !!binding
    && rowsForSession.length === 1
    && binding.tmuxSession === candidate.tmuxSession
  const harness = binding?.sessionKind || facts.launchRecipe?.kind || null
  const agent = {
    id: candidate.probe?.fleetId || binding?.id || facts.fleetId || null,
    friendly_name: binding?.friendlyName || facts.friendlyName || null,
    cwd: binding?.cwd || facts.launchRecipe?.cwd || null,
    registered_at: facts.createdAt || null,
  }
  // The resolver comes from what harness adapters export; no harness is named
  // here. Adapters without the export (goose today) resolve nothing, and
  // processOwnedOnly is accepted by every resolver signature (codex honors
  // it; the rest ignore the extra argument).
  let live = null
  const liveResolver = liveIdentityResolverMap()[harness] || null
  if (liveResolver) {
    live = await liveResolver({
      agent,
      tmuxSession: candidate.tmuxSession,
      tmuxArgs: TMUX_ARGS,
      tmuxSocket: TMUX_SOCKET,
      processOwnedOnly: true,
    })
  }
  return {
    fleetId: candidate.probe?.fleetId || binding?.id || null,
    mintId: null,
    sessionId: live?.sessionId || binding?.sessionId || null,
    sessionPath: live?.jsonlPath || binding?.sessionPath || null,
    ledgerBindsSingleRuntime,
    strongFieldSources: {
      fleetId: candidate.probe?.fleetId ? 'runtime-argv' : (binding?.id ? 'ledger' : null),
      sessionId: live?.sessionId ? 'harness-runtime' : (binding?.sessionId ? 'ledger' : null),
    },
    friendlyName: binding?.friendlyName || null,
    cwd: binding?.cwd || null,
    harness,
    model: binding?.model || null,
    envName: candidate.probe?.envName || binding?.envName || null,
    daemonKey: candidate.probe?.daemonKey || binding?.daemonKey || null,
    permissionGrant: binding?.permissionGrant || null,
  }
}

// The one write this path performs, and it is the write the mint was missing:
// the process facts of a runtime that is already up. `recordProcess` is the
// same call the launcher's result goes through, so the session facts and the
// seat binding follow the existing join. Nothing here spawns a process,
// requests a seat, or asks for a session name.
// The grant this runtime is bound under, resolved from the two authorities and
// normalized against this daemon's configuration -- before any write. The
// ordering matters as much as the answer: `recordProcess` persists the process
// fact and only then does `bindSeat` read the grant, so a grant rejected after
// the fact is rejected after the row has already been changed.
function partialMintPermissionGrant(facts, observed = {}) {
  const cwd = observed.cwd || facts.processState?.cwd || facts.launchRecipe?.cwd || null
  const config = withDaemonModelAliases(loadDaemonLaunchConfig(), readDaemonConfigForCwd(cwd))
  return resolvePartialMintPermissionAuthority({
    ledgerGrant: observed.permissionGrant || null,
    ledgerBindsSingleRuntime: !!observed.ledgerBindsSingleRuntime,
    // The recipe recorded on THIS mint row. `persistentLaunchRecipe` keeps
    // `permissionGrant` across restarts precisely so a wake can replay the
    // permissions the mint was issued under.
    recipeGrant: facts.launchRecipe?.permissionGrant ?? null,
    normalizeGrant: grant => normalizePermissionGrant(grant, config),
  })
}

async function recoverPartialMintRuntime(facts) {
  const decision = await resolvePartialMintRuntime({
    facts,
    expectedIdentity: partialMintExpectedIdentity,
    candidateSessions: partialMintCandidateSessions,
    listSessions: () => listSessionNames({ tmuxSocket: TMUX_SOCKET }),
    probeSession: session => sessionRuntimeState(session, { tmuxSocket: TMUX_SOCKET }),
    observeRuntimeIdentity: candidate => partialMintObservedIdentity(facts, candidate),
  })
  const adopting = decision.action === 'rebind' || decision.action === 'enrich'
  if (!adopting) {
    if (decision.action === 'hold') {
      log.warn(`mint ${facts.friendlyName || facts.mintId}: partial-mint recovery held (${decision.reason})`)
    }
    return decision
  }
  const observed = decision.observed || {}

  // Before the write, and it refuses rather than defaulting. A runtime nobody
  // can say what permissions it holds is not one to bind an identity to.
  const authority = partialMintPermissionGrant(facts, observed)
  if (!authority.ok) {
    log.warn(`mint ${facts.friendlyName || facts.mintId}: partial-mint recovery held (${authority.reason})`)
    return {
      action: 'hold',
      reason: authority.reason,
      session: decision.session,
      detail: authority.detail || null,
      examined: decision.examined,
    }
  }

  const expected = partialMintExpectedIdentity(facts)
  const recorded = facts.processState || {}
  // An enrich fills gaps in the fact that is already there. Every identity
  // field is taken from the record first, so completing the binding cannot
  // move the agent onto a different mint, fleet id, name, session or tmux --
  // and `updateProcessState` replaces the stored JSON wholesale, which is why
  // the untouched fields have to be carried through explicitly rather than
  // omitted.
  const enriching = decision.action === 'enrich'
  const processFact = {
    ...recorded,
    mint_id: recorded.mint_id || facts.mintId,
    fleet_id: recorded.fleet_id || expected.fleetId || observed.fleetId || null,
    name: recorded.name || facts.friendlyName || observed.friendlyName || null,
    tmux_session: enriching ? recorded.tmux_session : decision.session,
    cwd: recorded.cwd || observed.cwd || expected.cwd || null,
    harness: recorded.harness || observed.harness || expected.harness || null,
    model: recorded.model || observed.model || expected.model || null,
    session_id: recorded.session_id || observed.sessionId || facts.sessionId || null,
    session_path: recorded.session_path || observed.sessionPath || facts.sessionPath || null,
    permission_grant: authority.grant,
    machine_id: recorded.machine_id || MACHINE_ID,
    env_name: recorded.env_name || ACTIVE_ENV,
    daemon_key: recorded.daemon_key || `${MACHINE_ID}:${ACTIVE_ENV}`,
    alive: true,
  }
  const rebound = await daemonMintCore.recordProcess(facts.mintId, processFact)
  log.info(
    `mint ${facts.friendlyName || facts.mintId}: ${enriching ? 'completed' : 'rebound'} live runtime `
    + `${processFact.tmux_session} (${decision.reason}, grant from ${authority.source}) without spawning`,
  )
  return {
    action: enriching ? 'enriched' : 'rebound',
    reason: decision.reason,
    session: processFact.tmux_session,
    grantSource: authority.source,
    facts: rebound,
  }
}

daemonMintCore = createDaemonMintCore({
  store: mintStore,
  onBeforeLaunch: launch => launchCap.reserve('mint', launch),
  envName: ACTIVE_ENV,
  recoverExistingRuntime: recoverPartialMintRuntime,
  // The session is this mint's own launch, named by its pre-spawn record.
  terminateRetiredLaunch: ({ tmuxSession }) => terminateTmuxSession(tmuxSession, { tmuxSocket: TMUX_SOCKET }),
  registrationDeadlineMs: getMintRegistrationDeadlineMs(),
  processAlive: mintProcessAlive,
  launchProcess: async params => {
    const launchStartedAt = new Date().toISOString()
    const processFact = await launchMintProcess({
      ...params,
      mintId: params.mint_id,
      fleetId: params.fleet_id,
      requestedKind: params.kind,
      activeEnvName: ACTIVE_ENV,
      machineId: MACHINE_ID,
      tmuxSocket: TMUX_SOCKET,
      kickoffLogPath: kickoffLogPath(params.fleet_id || params.mint_id),
    })
    const recorded = stripCompiledPermissionSet(processFact)
    // Derived, not a harness name. This read `processFact.harness !== 'codex'`,
    // so muse returned here: no discovery, no recordSession(), facts.sessionId
    // stayed null, and mint-core deferred the route forever. The same file
    // already derives this way a hundred lines up.
    const deferredIdentityResolver = liveIdentityResolverMap()[processFact.harness] || null
    if (!launchNeedsIdentityDiscovery(processFact, deferredIdentityResolver)) return recorded
    // A fresh process can be alive before the file that names its session
    // exists: Codex and Muse open it after launch, and claude writes its
    // transcript -- under an isolated CLAUDE_CONFIG_DIR the ingestor never
    // scans -- only on its first turn. Persist the process and grant now;
    // discovery completes the join later. In particular, do not put the
    // global session-tree fallback on the mint's commit path: under machine
    // load that synchronous walk held process_state and the permission grant
    // unwritten for minutes after the agent logged in.
    void resolveIdentityUntil({
      resolve: deferredIdentityResolver,
      agent: {
        id: processFact.fleet_id || params.fleet_id || null,
        friendly_name: processFact.name || params.name || null,
        session_id: processFact.session_id || processFact.provisional_session_id || null,
        cwd: processFact.cwd,
        registered_at: launchStartedAt,
      },
      tmuxSession: processFact.tmux_session,
      tmuxArgs: TMUX_ARGS,
      tmuxSocket: TMUX_SOCKET,
      // Read only by the claude adapter's exact session-file lookup; every other
      // resolver ignores the extra argument, like processOwnedOnly below.
      projectsBase: claudeProjectsBaseForConfig(params.config || {}),
      processOwnedOnly: true,
      deadlineMs: getMintRegistrationDeadlineMs(),
      isProcessAlive: () => mintProcessAlive({ processState: processFact }),
    }).then(async live => {
      if (!live?.sessionId) return
      await daemonMintCore.recordSession(params.mint_id, {
        session_id: live.sessionId,
        session_path: live.jsonlPath || null,
      })
    }).catch(error => {
      log.warn(`mint ${processFact.name || params.name || params.mint_id}: deferred ${processFact.harness} session discovery failed: ${error.message}`)
    })
    return recorded
  },
  requestSeat: ({ mint_id, name, metadata, launch, fail_if_not_fresh }) => wsMintShell({
    localAgentId: mint_id,
    name,
    tmuxSession: null,
    cwd: launch.cwd,
    // The resolved alias, not the requested string: a mint that names no model
    // still runs on one, and `register.mjs` only writes metadata.model when it
    // is given a value. Sending the request meant every default-model agent
    // reached the roster with no model at all — the agents panel expansion has
    // a model chip and simply had nothing to show. `kind` below already takes
    // the resolved harness for the same reason.
    model: launch.modelSpec?.alias || launch.model,
    effort: launch.effort,
    permissionGrant: launch.permissionGrant,
    kind: launch.kind || 'codex',
    metadata: {
      ...permissionMetadata(launch.permissionGrant),
      ...spawnOptionMetadata(launch, launch.modelSpec),
      ...(metadata || {}),
    },
    failIfNotFresh: fail_if_not_fresh,
    machineId: MACHINE_ID,
    envName: ACTIVE_ENV,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  }),
  bindSeat: async facts => {
    const processFact = facts.processState || {}
    await bindMintSeatAndPublishRoute(facts, processFact, 'daemon-mint-join')
  },
})

const wakeMint = createDaemonWakeCore({
  store: mintStore,
  targetDaemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  recoverExistingRuntime: recoverPartialMintRuntime,
  retryPolicy: facts => ({
    attempts: 6,
    delayMs: 100,
    confirmExisting: (facts.processState?.harness || facts.launchRecipe?.kind) === 'bot',
  }),
  processAlive: async facts => {
    const tmuxSession = facts.processState?.tmux_session
    if (!tmuxSession) return false
    const state = await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })
    return state.runtime
  },
  processDaemonKey: async facts => {
    const tmuxSession = facts.processState?.tmux_session
    if (!tmuxSession) return null
    const runtime = await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })
    return runtime.daemonKey || facts.processState?.daemon_key || null
  },
  replaceProcess: async facts => {
    const tmuxSession = facts.processState?.tmux_session
    if (!tmuxSession) return false
    return terminateTmuxSession(tmuxSession, { tmuxSocket: TMUX_SOCKET })
  },
  resumeSession: (facts, wakeParams = {}) => launchCap.run('wake', {
    name: facts.friendlyName,
    kind: facts.launchRecipe?.kind,
    harness: facts.launchRecipe?.modelSpec?.harness,
  }, async slot => {
    const ledgerGrant = facts.fleetId ? (permissionLedger.get(facts.fleetId)?.permissionGrant || null) : null
    const wakePermission = compileWakePermissionProfile({
      facts,
      wakeParams,
      ledgerGrant,
      loadDaemonLaunchConfig,
      readDaemonConfigForCwd,
      withDaemonModelAliases,
      compilePermissionGrant,
    })
    const modelOverride = resolveWakeModelOverride({ facts, requestedModel: wakeParams.model, config: wakePermission.config })
    assertWakeModelGrant({ ...wakePermission, override: modelOverride, permissionGrant: ledgerGrant })
    const processFact = await launchMintProcess({
      ...recipeForWake(facts.launchRecipe, facts.mintId, { repoRoot: repoRoot() }),
      ...modelOverride,
      claudeCenter: wakeParams.claudeCenter ?? facts.launchRecipe?.claudeCenter,
      config: wakePermission.config || facts.launchRecipe?.config,
      // The project's lane now, for a session that has to move into one when
      // the agent is placed on an account. A wake with a grant already carries
      // it in `config`; without one, `config` is the recipe as minted.
      ...((wakeParams.claudeCenter ?? facts.launchRecipe?.claudeCenter) !== undefined && !wakePermission.config
        ? { projectAgentConfigDir: withDaemonModelAliases(loadDaemonLaunchConfig(), readDaemonConfigForCwd(wakePermission.cwd)).agentConfigDir || null }
        : {}),
      mintId: facts.mintId,
      fleetId: facts.fleetId,
      name: facts.friendlyName,
      kickoffLogPath: kickoffLogPath(facts.fleetId || facts.mintId),
      // Observed first, provisional second, with the provenance carried so
      // the launch result keeps it: a wake of a never-joined mint resumes
      // the launch emission, and recording that as observed would launder
      // the provisional value through the wake path.
      resumeId: facts.sessionId || facts.provisionalSessionId || null,
      resumeIdObserved: facts.sessionId != null,
      requestedKind: facts.processState?.harness || facts.launchRecipe?.kind || 'codex',
      permissionGrant: wakePermission.permissionGrant,
      permissionSet: wakePermission.permissionSet,
      activeEnvName: ACTIVE_ENV,
      machineId: MACHINE_ID,
      tmuxSocket: TMUX_SOCKET,
      exactTmuxSession: true,
      // F2 record-at-creation, same invariant as mint: a relaunched process
      // names its session before spawning (no-op when unchanged).
      recordPreSpawnSession: ({ tmuxSession, daemonKey }) => {
        slot?.setSession(tmuxSession)
        return mintStore.recordPreSpawnSession(facts.mintId, tmuxSession, daemonKey)
      },
      onBeforeProcessStart: ({ tmuxSession }) => slot?.markStarting(tmuxSession),
      onProcessCreated: ({ paneId }) => slot?.setPane(paneId),
      onProcessNotStarted: () => slot?.markNotStarted(),
    })
    facts = {
      ...facts,
      launchRecipe: {
        ...(facts.launchRecipe || {}),
        ...modelOverride,
        permissionGrant: wakePermission.permissionGrant || facts.launchRecipe?.permissionGrant || ledgerGrant || null,
      },
    }
    await bindMintSeatAndPublishRoute({ ...facts, processState: processFact }, processFact, 'daemon-wake')
    return processFact
  }),
})

// What a mint resolves before anything else: where it runs, which model, whose
// agent it is, and so which seat it lands on. rpcMint takes its launch from this,
// and the seat check before a mint (seat-usage with `mint`) reads the same, so
// the two cannot disagree about which seat a mint uses.
function resolveMintPlan(params = {}) {
  const cwd = resolveMintCwd({
    cwd: params.cwd,
    project: params.project,
    getProjectSourceDir: project => sourceSync.getSourceDir(project),
  })
  const daemonConfig = readDaemonConfigForCwd(cwd)
  const spawnConfig = withDaemonModelAliases(loadDaemonLaunchConfig(), daemonConfig)
  const explicitKind = String(params.kind || '').trim().toLowerCase()
  const {
    permissionRequest: _permissionRequest,
    delegate: _delegate,
    operation_id: _operationId,
    fleet_operation: _fleetOperation,
    id: _transportId,
    ...requestedModelOptions
  } = params.modelOptions && typeof params.modelOptions === 'object' && !Array.isArray(params.modelOptions)
    ? params.modelOptions
    : {}
  const modelSpec = explicitKind === 'bot'
    ? BOT_MODEL_SPEC
    : resolveLaunchModelSpec(params.model, {
        config: spawnConfig,
        modelOptions: requestedModelOptions,
        effort: params.effort,
      })
  const requester = params.requester || { id: 'localhost', human: true }
  // Whose agent this is, and so which Claude account a new Claude agent bills:
  // an explicit account, else that person's (accounts.claude.people), else the
  // default. The account is recorded whenever one applies, the default
  // included, so the agent's account is a fact of its mint and not a reading of
  // the default switch (which the owner flips). A default mint records it only
  // when the lane is under a declared account: there the launch picks the same
  // tree either way, and elsewhere no account applies to it.
  const forPerson = mintForPerson({
    requestedFor: params.for,
    requester,
    recordedFor: id => mintStore.resolve(id)?.launchRecipe?.for || null,
  })
  const mintCenter = claudeAccountApplies({
    kind: explicitKind || modelSpec.harness,
    model: modelSpec.id || params.model,
    harnessOptions: modelSpec.harnessOptions,
  })
    ? resolveMintClaudeCenter({ requestedCenter: params.claudeCenter, forPerson, accounts: spawnConfig.accounts })
    : { center: params.claudeCenter, source: params.claudeCenter === undefined ? 'default' : 'explicit' }
  const mintClaudeCenter = mintCenter.source !== 'default' ? mintCenter.center
    : mintCenter.center !== undefined && claudeLaneAccount(spawnConfig.agentConfigDir, { accounts: spawnConfig.accounts }) ? mintCenter.center
      : undefined
  return { cwd, daemonConfig, spawnConfig, explicitKind, requestedModelOptions, modelSpec, requester, forPerson, mintCenter, mintClaudeCenter }
}

// The seat-usage policy for a planned mint, from the reading this daemon holds:
// never a wait (daemon/mint-seat-verdict.mjs).
function mintSeatVerdictFor(plan, { force = false } = {}) {
  return mintSeatVerdictFrom(plan, cachedSeatUsage({ cwd: plan.cwd }).seats, { force })
}

// The base-lane warning for a planned mint (agent-launch/paper-lane.mjs), read
// by the mint itself and by the seat check before it, like the seat verdict.
function mintLaneWarningFor(plan, params = {}) {
  return mintLaneWarning({
    project: params.project, cwd: plan.cwd, bindings: sourceSync.bindingRecords(),
    agentConfigDir: plan.spawnConfig.agentConfigDir, accounts: plan.spawnConfig.accounts,
    permissionRequest: params.permissionRequest, defaultProfile: plan.daemonConfig?.default || null,
  })
}

async function rpcMint(params = {}) {
  const plan = resolveMintPlan(params)
  const { cwd, daemonConfig, spawnConfig, explicitKind, requestedModelOptions, modelSpec, requester, forPerson, mintCenter, mintClaudeCenter } = plan
  const laneWarning = mintLaneWarningFor(plan, params)
  if (laneWarning) log.warn(laneWarning)
  const spawnerGrant = permissionLedger.get(requester.id) || permissionLedger.grantFor(requester)
  const defaultProfile = daemonConfig?.default || null
  const grantConfig = defaultProfile
    ? { ...spawnConfig, projectPermissionProfiles: { ...(spawnConfig.projectPermissionProfiles || {}), [cwd]: defaultProfile } }
    : spawnConfig
  const grant = resolveSpawnGrant({
    permissionRequest: params.permissionRequest,
    requester,
    spawnerPermissionSet: compilePermissionGrant(grantConfig, spawnerGrant.permissionGrant, { cwd }),
    spawnerPermissionProfile: permissionGrantProfileName(spawnerGrant.permissionGrant),
    spawnerPermissionGrant: spawnerGrant.permissionGrant,
    model: modelSpec.id,
    kind: modelSpec.harness,
    modelCap: modelSpec.cap || null,
    config: grantConfig,
    cwd,
  })
  const mintClampLine = permissionClampLine(grant.permissionClamp)
  if (mintClampLine) {
    log.warn(`mint ${params.friendly_name || params.name || '(unnamed)'}: ${mintClampLine}`)
  }
  // An exhausted seat refuses the mint unless the caller passed force; a low one
  // mints with a warning on the reply. Every mint reaches this (delegate, CLI,
  // Mint UI), before anything is reserved or launched.
  const { verdict: seatVerdict } = mintSeatVerdictFor(plan, { force: params.force === true })
  if (seatVerdict?.refuse) {
    log.warn(`mint ${params.friendly_name || params.name || '(unnamed)'} refused: ${seatVerdict.refuse}`)
    return { ok: false, reason: 'seat-exhausted', code: 'seat-exhausted', error: `mint refused: ${seatVerdict.refuse}` }
  }
  const failIfNotFresh = !!params.failIfNotFresh || !!params.fail_if_not_fresh
  let preReservedBotFleetId = null
  const cleanupPreReservedBotSeat = async reason => {
    if (!preReservedBotFleetId) return
    try {
      await markAgentDead(preReservedBotFleetId)
    } catch (e) {
      log.warn(`mint ${params.friendly_name || params.name || '(unnamed)'}: could not mark pre-reserved bot shell ${preReservedBotFleetId} dead after ${reason}: ${e.message}`)
    }
  }
  // A named bot mint that already recorded an identity is the same bot starting
  // again, not a new one, so it launches under the identity it has. mint-core makes
  // exactly this check before requesting a seat; the bot pre-reservation below runs
  // outside it, and without the same check every restart asks the allocator for a
  // fresh agent named after the bot. The shell that request creates then holds the
  // name, so the next restart cannot have it — the launcher competes with its own
  // child, and loses to itself every time.
  const recordedBotMint = explicitKind === 'bot' && !(params.fleet_id || params.agent_id)
    ? recordedMintIdentity(mintStore, params.mint_id)
    : null
  if (recordedBotMint) {
    params = {
      ...params,
      fleet_id: recordedBotMint.fleetId,
      friendly_name: recordedBotMint.friendlyName || params.friendly_name || params.name || null,
      botName: params.botName || params.bot_name || params.name || null,
    }
  }
  if (explicitKind === 'bot' && !(params.fleet_id || params.agent_id)) {
    const requestedName = params.friendly_name || params.name || null
    const mintId = params.mint_id || randomUUID()
    const botSeat = await wsMintShell({
      localAgentId: mintId,
      name: requestedName,
      tmuxSession: null,
      cwd,
      model: 'bot',
      kind: 'bot',
      metadata: params.metadata || null,
      failIfNotFresh,
      machineId: MACHINE_ID,
      envName: ACTIVE_ENV,
      daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    })
    const assignedFleetId = botSeat?.fleet_id || botSeat?.server_agent_id || botSeat?.agent?.id || null
    if (!assignedFleetId) throw new Error('bot mint returned no fleet_id')
    const assignedName = botSeat?.friendly_name || botSeat?.assigned_name || botSeat?.agent?.friendly_name || requestedName
    preReservedBotFleetId = assignedFleetId
    if (failIfNotFresh && requestedName && assignedName !== requestedName) {
      await cleanupPreReservedBotSeat(`name changed to ${assignedName || '(none)'}`)
      throw new Error(`Spawn name "${requestedName}" is unavailable: mint-shell assigned "${assignedName || '(none)'}" instead. Wake the existing agent.`)
    }
    params = {
      ...params,
      mint_id: mintId,
      fleet_id: assignedFleetId,
      friendly_name: assignedName,
      botName: params.botName || params.bot_name || requestedName,
    }
  }
  const resolvedEffort = params.effort ?? modelSpec.normalizedOptions?.effort ?? null
  const resolvedOptionMeta = spawnOptionMetadata(
    { effort: resolvedEffort, modelOptions: requestedModelOptions },
    modelSpec,
  )
  const mintMetadata = {
    ...permissionMetadata(grant.permissionGrant),
    ...resolvedOptionMeta,
    ...(params.metadata || {}),
  }
  let facts
  try {
    facts = await daemonMintCore.mint({
      mint_id: params.mint_id || null,
      fleet_id: params.fleet_id || params.agent_id || null,
      name: params.friendly_name || params.name || null,
      metadata: mintMetadata,
      request_seat: !(params.fleet_id || params.agent_id),
      fail_if_not_fresh: failIfNotFresh,
      onLifecycleEvent: params.onLifecycleEvent,
      launch: {
        name: params.friendly_name || params.name || null,
        model: params.model,
        modelSpec,
        modelOptions: resolvedOptionMeta.modelOptions,
        launchWarnings: resolvedOptionMeta.launchWarnings,
        config: spawnConfig,
        kind: params.kind || modelSpec.harness,
        botScript: params.botScript || params.bot_script || params.script || null,
        botName: params.botName || params.bot_name || null,
        botPidFile: params.botPidFile || params.bot_pid_file || null,
        botHeartbeatFile: params.botHeartbeatFile || params.bot_heartbeat_file || null,
        botWaitChannel: params.botWaitChannel || params.bot_wait_channel || null,
        // The bot's declared `env:`. Both ends of this were already built --
        // agent-launch/index.mjs threads `botEnv` through and the bot harness
        // emits it -- and this object, the transport between them, simply did not
        // list the field. It sits in the launch recipe, so a wake replays the
        // same settings rather than starting the bot unconfigured.
        botEnv: params.botEnv || params.bot_env || null,
        cwd,
        effort: resolvedEffort,
        mode: params.mode,
        permissionRequest: params.permissionRequest,
        permissionGrant: grant.permissionGrant,
        permissionSet: grant.permissionSet,
        acknowledgeNoSecurity: params.acknowledgeNoSecurity,
        requester: params.requester,
        ...(forPerson ? { for: forPerson } : {}),
        ...(mintClaudeCenter !== undefined ? { claudeCenter: mintClaudeCenter } : {}),
      },
    })
  } catch (e) {
    await cleanupPreReservedBotSeat(e.message || 'launch failed')
    throw e
  }
  if ((params.failIfNotFresh || params.fail_if_not_fresh) && facts.registrationError) {
    throw new Error(facts.registrationError)
  }
  const joined = !!facts.joinedAt
  const launchedPendingIdentity = !joined && !!facts.fleetId && !!facts.processState
  // A mint that gives up returns; it does not throw. Every cleanup here was
  // written as a `catch`, so the pre-reserved bot shell survived a failure
  // expressed as a return value. That branch was unreachable while both mint
  // retry loops were unbounded -- mint() could not return un-joined -- and
  // bounding them is what makes it reachable, so it is closed in the same
  // change.
  //
  // Only when nothing is running under it. An un-joined mint whose process is
  // alive is an agent that has not bound yet, and it can still bind through the
  // login marker; marking its seat dead would retire a live agent's identity.
  //
  // Confirmed dead, not merely not-confirmed-alive. The probe answers `runtime:
  // false` both when the session is empty and when it could not look -- a missing
  // tmux socket, or `ps` exceeding its 5s timeout, which is likeliest exactly when
  // the box is loaded and mints are already failing. Read as a plain boolean it
  // retires the identity of a live agent on a slow `ps`, which is the outcome the
  // paragraph above exists to prevent. Not looking is not evidence of absence.
  if (!joined && await mintProcessConfirmedDead(facts)) {
    await cleanupPreReservedBotSeat(facts.registrationError || 'launched but never joined the fleet')
  }
  return {
    ok: joined || launchedPendingIdentity,
    pending: launchedPendingIdentity || undefined,
    mint_id: facts.mintId,
    fleet_id: facts.fleetId,
    agent_id: facts.fleetId,
    name: facts.friendlyName,
    // Which daemon prepared this mint. The bot path above already hands these
    // three to wsMintShell, so the daemon has always known them — it just did
    // not say so on the way back. Their absence is why the route-proof gate was
    // reverted twice on 08-11: the real success path returned no proof and so
    // failed identically to the denial path, which no denial test can catch.
    machine_id: MACHINE_ID,
    env_name: ACTIVE_ENV,
    daemon_key: `${MACHINE_ID}:${ACTIVE_ENV}`,
    tmux_session: facts.processState?.tmux_session || null,
    session_id: facts.sessionId,
    provisional_session_id: facts.provisionalSessionId || null,
    joined,
    ...(!joined && !launchedPendingIdentity ? {
      reason: facts.registrationError ? 'registration-deferred' : 'join-failed',
      error: facts.registrationError || `mint ${facts.mintId} launched but never joined the fleet`,
    } : {}),
    registration_deferred: !!facts.registrationError,
    registration_error: facts.registrationError || null,
    permission_grant: grant.permissionGrant,
    permission_clamp: grant.permissionClamp || null,
    // The alias the agent will actually run as, resolved here because this is
    // the side that holds the daemon config. The server stamps the mint row
    // from this; its own resolution can only guess, since it has no config.
    model: modelSpec.alias || null,
    effort: resolvedEffort,
    model_options: resolvedOptionMeta.modelOptions,
    launch_warnings: resolvedOptionMeta.launchWarnings || null,
    seat_warning: seatVerdict?.warn || null,
    lane_warning: laneWarning,
    options_recorded: true,
    launch_metadata: {
      ...(modelSpec.alias ? { model: modelSpec.alias } : {}),
      ...(grant.permissionGrant ? { permissionGrant: grant.permissionGrant } : {}),
      ...resolvedOptionMeta,
    },
  }
}

async function rpcWake(params = {}, { cause = 'unstated' } = {}) {
  const identifier = params.mint_id || params.mintId || params.fleet_id || params.fleetId || params.name
  const facts = mintStore.resolve(identifier)
  // Every wake says who asked. A wake the log cannot explain is a loop nobody
  // can find: the teacher bot was started 13,356 times from 2026-10-31 and the
  // only trace here was its liveness flapping.
  log.info(`wake requested: agent=${facts?.fleetId || identifier} name=${facts?.friendlyName || '?'} cause=${cause}`)
  // A retired identity does not get a process. Every wake reaches this one
  // function -- the server RPC, the notification-symptom remedy, and the local
  // lifecycle socket -- so refusing here closes all three, and the local socket
  // is the one that mattered: it logs nothing on success, so on 2026-10-03 it
  // started a process for ba-synthesis-read-opus 40s after a human killed it
  // and left no record at all. That process then ran for 27 minutes looking
  // awake while every login it made was refused and six of Skip's messages
  // were dropped.
  //
  // Named with the verb that resolves it, because the caller cannot see the
  // mint row: a wake refusal that said only "retired" would send the reader
  // looking for a flag they have no way to read.
  const retired = retiredRefusal(facts, identifier)
  if (retired) throw retired
  const claudeCenter = resolveWakeClaudeCenter({ facts, requestedCenter: params.claudeCenter, accounts: loadDaemonLaunchConfig().accounts })
  if (claudeCenter !== undefined && await mintProcessAlive(facts)) {
    throw new Error(`wake refused for "${facts.friendlyName}": the existing runtime is still alive; hibernate it before selecting an account`)
  }
  if (params.model && params.model !== facts?.launchRecipe?.model) {
    const cwd = facts?.launchRecipe?.cwd
    const config = withDaemonModelAliases(loadDaemonLaunchConfig(), readDaemonConfigForCwd(cwd))
    const permissionGrant = facts?.fleetId ? permissionLedger.get(facts.fleetId)?.permissionGrant : null
    await validateWakeModelContinuation({ facts, requestedModel: params.model, wakeParams: params, config, permissionGrant, processAlive: mintProcessAlive })
  }
  // Recovery for an agent that never joined. Was codex-only, which meant a
  // muse agent that missed discovery at mint time could never get it back --
  // waking it did not repair the route. Every muse agent minted before this
  // was therefore a permanent write-off rather than a retry.
  const wakeIdentityResolver = facts?.processState?.harness
    ? liveIdentityResolverMap()[facts.processState.harness] || null
    : null
  if (
    wakeIdentityResolver
    && !facts.joinedAt
    && await mintProcessAlive(facts)
  ) {
    const live = await resolveIdentityUntil({
      resolve: wakeIdentityResolver,
      agent: {
        id: facts.fleetId || null,
        friendly_name: facts.friendlyName || null,
        session_id: facts.sessionId || facts.provisionalSessionId || null,
        cwd: facts.processState.cwd,
        registered_at: facts.createdAt,
      },
      tmuxSession: facts.processState.tmux_session,
      tmuxArgs: TMUX_ARGS,
      tmuxSocket: TMUX_SOCKET,
      projectsBase: claudeProjectsBaseForConfig(facts.launchRecipe?.config || {}),
      processOwnedOnly: true,
      deadlineMs: getMintRegistrationDeadlineMs(),
      isProcessAlive: () => mintProcessAlive(facts),
    })
    if (live?.sessionId) {
      await daemonMintCore.recordSession(facts.mintId, {
        session_id: live.sessionId,
        session_path: live.jsonlPath || null,
      })
    }
  }
  const out = await wakeMint(params)
  recordWakeClaudeCenter({ store: mintStore, mintId: facts?.mintId, center: claudeCenter, result: out })
  await announceWakeBaseResolution(out)
  await recordWakeProvisionalSession(facts?.mintId, out)
  const wokenAgentId = out?.fleet_id || out?.fleetId || facts?.fleetId || null
  deferredWakes.noteWoken(wokenAgentId, cause)
  const launchMeta = launchMetadataForAgent(wokenAgentId, mintStore.resolve(identifier) || facts)
  return launchMeta ? { ...out, launch_metadata: launchMeta } : out
}

// A wake that relaunched fresh rotated the provisional identity: the launch
// emission names a new session while the column still holds the abandoned
// one, and the next wake would resume the stale id into a loud stale-session
// failure. wake-core persists the process fact but never touches identity
// columns, so the column update is this post-step. Best effort by the same
// contract as the announcement: the wake already succeeded.
async function recordWakeProvisionalSession(mintId, out) {
  const rotated = out?.provisional_session_id || out?.provisionalSessionId || null
  if (!mintId || !rotated) return
  try {
    mintStore.updateProvisionalSession(mintId, rotated)
  } catch (error) {
    // The wake already succeeded: failing it on a stale bookkeeping column
    // would report a live recovery as a failure. Next wake re-derives.
    log.warn(`wake provisional session record failed for ${mintId}: ${error?.message || error}`)
  }
}

// A wake that resumed under a non-configured base substituted surfaces: the
// agent runs on the base that owns its session, not the lane bundle its
// config names. The substitution must be announced, never silent — push the
// verdict to the server, which parks it where the agent's login hands it
// over and records it on the row. Best effort by contract: the wake already
// succeeded, and a failed announcement must never fail it.
async function announceWakeBaseResolution(out) {
  const agentId = out?.fleetId || out?.fleet_id || null
  if (!out?.session_base_mismatch || !agentId) return
  try {
    await sendMsg({
      type: 'wake-base-resolved',
      agent_id: agentId,
      session_id: out?.sessionId || out?.session_id || null,
      resolved: {
        kind: out.session_base_kind || null,
        name: out.session_base_name || null,
        path: out.session_base || null,
      },
      configured: { path: out.session_base_configured || null },
      daemon_key: `${MACHINE_ID}:${ACTIVE_ENV}`,
      ts: new Date().toISOString(),
    })
  } catch (error) {
    // The wake already succeeded: failing it on a lost announcement would
    // report a delivered recovery as a failure.
    log.warn(`wake-base-resolved push failed for ${agentId}: ${error?.message || error}`)
  }
}

// The server's retirement verdict, applied to this box's processes.
//
// Skip's ruling, 2026-10-03 (message 8895663, "lol yes" to "when an agent is
// killed, should any process still running for it be stopped too? Today it
// isn't."). Death already meant no delivery; it now also means no process, so
// the daemon's "a process exists, therefore awake" and the server's "this
// identity is dead" can no longer disagree forever.
//
// The daemon decides nothing here. The server owns `dead` and this writes down
// what it is told, which is the same contract as the never-joined admission in
// the other direction. Recording before killing is deliberate: the flag is what
// stops the NEXT wake, so a kill that fails must still leave the identity
// refusing to start rather than silently killable-but-wakeable.
function withLocalAgentIdResolver(fn) {
  let ownedLedger = null
  try {
    const ledgerDb = path.join(CONFIG_DIR, 'fleet-daemon.db')
    if (fs.existsSync(ledgerDb)) ownedLedger = createLocalAgentLedger(ledgerDb)
  } catch {
    ownedLedger = null
  }
  const resolveLocalAgentId = fleetId => {
    if (!fleetId) return null
    const fromMint = mintStore.getMintIdByFleetId(fleetId) || null
    if (fromMint) return fromMint
    try { return ownedLedger?.get?.(fleetId)?.localAgentId || null } catch { return null }
  }
  try {
    return fn(resolveLocalAgentId)
  } finally {
    try { ownedLedger?.close?.() } catch { /* already closed */ }
  }
}

function rpcSetAgentInteractionMode({ agent_id, mode, revision, set_by }) {
  if (!agent_id) throw new Error('set-agent-interaction-mode requires agent_id')
  return withLocalAgentIdResolver(resolveLocalAgentId => {
    const localAgentId = resolveLocalAgentId(agent_id)
    const out = setModeForAgent({
      fleetId: agent_id,
      localAgentId,
      mode,
      setBy: set_by || 'server',
      revision: revision ?? null,
    })
    if (out.failed?.length) {
      throw new Error(`interaction mode write failed for ${agent_id}: ${out.failed.map(f => `${f.id}: ${f.error}`).join('; ')}`)
    }
    return { ok: true, mode: out.mode, written: out.written }
  })
}

function rpcSyncAgentInteractionModes({ rows }) {
  const list = Array.isArray(rows) ? rows : []
  const outcome = withLocalAgentIdResolver(resolveLocalAgentId =>
    rebuildModeFiles(list, { setBy: 'daemon-rebuild', resolveLocalAgentId }),
  )
  const wrote = outcome.filter(r => r.ok).length
  const failed = outcome.filter(r => !r.ok).length
  log.info(`interaction modes synced from server: ${list.length} agent rows, ${wrote} files written${failed ? `, ${failed} failed` : ''}`)
  return { ok: true, rows: list.length, wrote, failed }
}

// The course lock (shared/course-lock.mjs). The server says which of this
// daemon's agents belong to the course; the course root is this machine's own
// checkout of the course project, null when it is not linked here.
const courseLockMirror = createCourseLockMirror()

async function rpcSyncCourseLock({ courseProject = null, rows = [] } = {}) {
  const courseRoot = courseProject ? sourceSync.getSourceDir(courseProject) || null : null
  // Local ids are resolved now, for course agents only, while the ledger is
  // open; the mirror's file work runs after it closes.
  const courseRows = withLocalAgentIdResolver(resolveLocalAgentId =>
    (Array.isArray(rows) ? rows : []).filter(row => row?.course === true && row.fleetId).map(row => {
      let localAgentId = null
      try { localAgentId = resolveLocalAgentId(row.fleetId) } catch { localAgentId = null }
      return { ...row, localAgentId }
    }))
  const outcome = await courseLockMirror.sync({ courseProject, courseRoot, rows: courseRows })
  const { failed } = outcome
  log.info(`course lock synced from server: ${courseProject || 'no course'} at ${courseRoot || 'no checkout here'}; ${outcome.course} course file(s) for ${Array.isArray(rows) ? rows.length : 0} agent(s); ${outcome.written} written, ${outcome.removed} removed${failed.length ? `, ${failed.length} failed: ${failed.map(row => `${row.id}: ${row.error}`).join('; ')}` : ''}`)
  return { ok: failed.length === 0, courseProject, courseRoot, written: outcome.written, removed: outcome.removed, failed }
}

async function rpcAgentRetired(params = {}) {
  const agentId = params.agent_id || params.agentId
  if (!agentId) throw new Error('agent-retired requires agent_id')
  const retired = params.retired !== false
  const facts = mintStore.getByFleetId(agentId)
  if (!facts?.mintId) {
    // No mint row on this box: nothing to record and nothing of ours to kill.
    // Reported rather than swallowed, because the server chose this daemon from
    // a route and a route pointing at a box with no row is worth seeing.
    if (retired) {
      removeModeFiles({ fleetId: agentId })
      removeCourseLockFiles({ fleetId: agentId })
    }
    log.warn(`agent-retired ${agentId}: no mint row on ${MACHINE_ID}:${ACTIVE_ENV}, nothing recorded`)
    return { ok: true, unknown_agent: true }
  }
  mintStore.setRetired(facts.mintId, retired)
  if (!retired) {
    log.info(`agent-retired cleared: ${facts.friendlyName || agentId} may be woken again`)
    return { ok: true, retired: false }
  }
  removeModeFiles({ fleetId: agentId, localAgentId: facts.mintId })
  removeCourseLockFiles({ fleetId: agentId, localAgentId: facts.mintId })
  const killed = await terminalRpc.handlers['kill-session']({ agent_id: agentId })
  log.info(
    `agent retired: ${facts.friendlyName || agentId} session=${facts.processState?.tmux_session || '(none recorded)'} `
    + `kill=${killed?.already_unavailable ? 'already-absent' : 'sent'}${params.reason ? ` reason=${params.reason}` : ''}`
    + `${params.cause ? ` cause=${JSON.stringify(String(params.cause))}` : ''}`
  )
  return { ok: true, retired: true, killed }
}

// Kill the agent's session and bring it back, entirely inside the daemon.
//
// This exists so an agent can restart ITSELF. Doing it from the agent's own
// shell cannot work: the hibernate kills the tmux session the CLI is running in,
// so the process that was going to issue the wake dies first and the agent never
// comes back. Skip, 2026-08-08 17:22 EDT: "you have to bounce it off the demon,
// so that you can do it to yourself. That is the point."
//
// It matters because MCP-client code reaches an agent only when that agent's
// process restarts — so a fix can be merged, deployed, and invisible to every
// running agent, including the one that shipped it.
//
// Both halves already exist here; this only composes them, so there is no second
// mechanism to keep in step with hibernate or wake.
const rpcRestart = createRestart({
  store: mintStore,
  killSession: args => terminalRpc.handlers['kill-session'](args),
  listSessions: () => terminalRpc.handlers['list-sessions'](),
  wakeMint: params => wakeMint(params),
  announceWake: woke => announceWakeBaseResolution(woke),
})

const machineRpc = createMachineRpc({
  sendMsg,
  log,
  getPid: () => process.pid,
  executionDbPath: path.join(CONFIG_DIR, 'daemon-rpc-executions.sqlite'),
  isShuttingDown: () => shutdownStarted,
})
machineRpc.register({
  'resolve-agent-route': resolveAgentRoute,
  'project-working-agents': createProjectWorkingAgents({ permissionLedger, daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`, log }),
  'hook-evidence': params => remoteEvidence.admitHook(params),
  'server-activity': params => remoteEvidence.admitServerActivity(params),
  'native-subagent-routes': ({ parent_agent_id, child_agent_ids }) =>
    jsonlIngestor.nativeSubagentRoutes(parent_agent_id, child_agent_ids),
  'native-subagent-route-for-tool-use': ({ parent_agent_id, tool_use_id }) =>
    jsonlIngestor.nativeSubagentRouteForToolUse(parent_agent_id, tool_use_id),
  ...terminalRpc.handlers,
  'launch-failed-server-side': rpcLaunchFailedServerSide,
  'agent-retired': rpcAgentRetired,
  'set-agent-interaction-mode': rpcSetAgentInteractionMode,
  'sync-agent-interaction-modes': rpcSyncAgentInteractionModes,
  'sync-course-lock': rpcSyncCourseLock,
  'notification-symptom': rpcNotificationSymptom,
  ...agentLauncher.handlers,
  // Availability for a project the server names without a directory: probed
  // from the project's own checkout here, so its lane decides the answer.
  'spawn-availability': (params = {}) => agentLauncher.handlers['spawn-availability']({
    ...params,
    cwd: params.cwd || (params.project ? sourceSync.getSourceDir(params.project) || null : null),
  }),
  'mint': rpcMint,
  // The seat reading this daemon holds, answered at once. Given `mint` (the
  // mint's model, kind, cwd, account), also what that mint would do: the same
  // verdict rpcMint enforces, so a caller can refuse before reserving anything.
  'seat-usage': (params = {}) => {
    const held = cachedSeatUsage({ cwd: params?.cwd || null })
    if (!params?.mint || typeof params.mint !== 'object') return held
    try {
      const plan = resolveMintPlan({ ...params.mint, requester: params.mint.requester || undefined })
      const { seat, verdict } = mintSeatVerdictFor(plan, { force: params.mint.force === true })
      return { ...held, mint: { seat, verdict, lane_warning: mintLaneWarningFor(plan, params.mint) } }
    } catch (e) {
      // A model this daemon cannot resolve is the mint's own error to report.
      return { ...held, mint: { seat: null, verdict: null, error: e.message || String(e) } }
    }
  },
  'wake': params => rpcWake(params, { cause: `server request${params?.fleet_operation?.sender ? ` from ${params.fleet_operation.sender}` : ''}` }),
  'app-surface': () => readAppSurface(),
  'agent-accounts': params => {
    const identifier = params.fleet_id || params.fleetId
    const facts = mintStore.resolve(identifier)
    if (!facts) return { ok: false, error: `no mint row for ${identifier} on ${MACHINE_ID}:${ACTIVE_ENV}` }
    return agentAccountChoices({ facts, accounts: loadDaemonLaunchConfig().accounts })
  },
  ...localArtifacts.handlers,
  'mirror-shadow-ref': shadowMirror.mirrorShadowRef,
  'project-git-remote': ({ project, operation, ...params }) => sourceSync.remoteOperation(project, operation, params),
  'source-sync-states': () => sourceSync.syncStates(),
  'project-source-directory': ({ project }) => {
    const sourceDir = sourceSync.getSourceDir(project)
    if (!sourceDir) throw new Error(`${project}: no linked checkout on this machine`)
    const binding = sourceSync.bindingRecords().find(item => item.project === project)
    return { sourceDir, directoryName: path.basename(sourceDir), bindingId: binding.bindingId }
  },
  'project-course-location': ({ project, courseProject }) => courseSourceLocation(
    sourceSync.getSourceDir(project), sourceSync.getSourceDir(courseProject)),
  'project-book-completion': ({ project, book, acceptedRevision, mergeIntoMain = true }) =>
    inspectCompletedBookItem({ project, book, acceptedRevision, sourceSync, mergeIntoMain }),
  'project-book-completion-close': ({ project, completedBook }) =>
    closeCompletedBookItem({ project, completedBook, sourceSync, unlinkSource: rpcUnlinkProjectSource }),
  'project-book-edit': ({ itemProject, completedBook, projectMetadata }) =>
    editCompletedBookItem({ project: itemProject, completedBook, projectMetadata, sourceSync, linkSource: rpcLinkProjectSource }),
  'project-source-rename-directory': rpcRenameProjectDirectory,
  'project-source-rename-name': rpcRenameProjectName,
  'course-site-post': params => courseSitePost.start(params),
  'course-site-post-status': params => courseSitePost.status(params),
})

function startLocalLifecycleRpc() {
  fs.mkdirSync(path.dirname(LOCAL_RPC_SOCKET), { recursive: true })
  fs.rmSync(LOCAL_RPC_SOCKET, { force: true })
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    let raw = ''
    let observing = true
    const writeFrame = payload => {
      if (!observing || socket.destroyed || !socket.writable) return
      socket.write(`${JSON.stringify(payload)}\n`)
    }
    socket.setEncoding('utf8')
    socket.on('data', chunk => { raw += chunk })
    socket.on('error', () => { observing = false })
    socket.on('close', () => { observing = false })
    socket.on('end', () => {
      let request
      try {
        if (shutdownStarted) throw new Error('Daemon is shutting down; request was not executed')
        request = JSON.parse(raw || '{}')
        const op = String(request.op || '').trim()
        const handlers = {
          mint: rpcMint,
          wake: params => rpcWake(params, { cause: 'local lifecycle socket (tlda agent wake on this machine)' }),
          restart: rpcRestart,
          spawn: agentLauncher.handlers.spawn,
          'project-source-link': rpcLinkProjectSource,
          'project-source-unlink': rpcUnlinkProjectSource,
          'project-source-status': () => sourceSync.watchedProjects(),
          'project-rebuild': rpcRebuildProject,
          'project-publish-revision': rpcPublishProjectRevision,
          'project-git-remote': ({ project, operation, ...params }) => sourceSync.remoteOperation(project, operation, params),
          'project-source-reline': rpcRelineProjectSource,
        }
        const handler = handlers[op]
        if (!handler) throw new Error(`unsupported local daemon op: ${op || '(missing)'}`)
        const params = {
          ...(request.params || {}),
          onLifecycleEvent: (event, data = {}) => writeFrame({ event, data }),
        }
        Promise.resolve(handler(params))
          .then(result => {
            if (observing) socket.end(`${JSON.stringify({ ok: true, result })}\n`)
          })
          .catch(e => {
            if (observing) socket.end(`${JSON.stringify({ ok: false, error: e.message || String(e) })}\n`)
          })
      } catch (e) {
        if (observing) socket.end(`${JSON.stringify({ ok: false, error: e.message || String(e) })}\n`)
      }
    })
  })
  server.on('error', error => {
    log.error(`local lifecycle rpc failed: ${error.message}`)
    sendMsg({
      type: 'daemon-warning',
      warning: 'local-lifecycle-rpc-failed',
      error: error.message,
      socket: LOCAL_RPC_SOCKET,
    })
    process.exit(1)
  })
  server.listen(LOCAL_RPC_SOCKET, () => {
    try {
      fs.chmodSync(LOCAL_RPC_SOCKET, 0o600)
    } catch (error) {
      log.error(`local lifecycle rpc socket hardening failed: ${error.message}`)
      server.close(() => process.exit(1))
      return
    }
    log.info(`local lifecycle rpc listening on ${LOCAL_RPC_SOCKET}`)
  })
}

startLocalLifecycleRpc()

async function handleRpc(msg) {
  return daemonOperationContext.run(msg.fleet_operation || null, () => machineRpc.handleRpc(msg))
}

// ---------- WS connection ----------

// The server link: every message goes over the broker. See
// daemon/broker-transport.mjs for what is buffered and what is not.
const brokerLink = createDaemonBrokerTransport({
  serverUrl: SERVER,
  token: TOKEN,
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  bufferFile: BROKER_BUFFER_FILE,
  onFrame: msg => handleServerMessage(msg),
  onConnected: ({ reconnect }) => onBrokerConnected(reconnect),
  onDisconnected: reason => onBrokerDisconnected(reason),
  bootId: BOOT_ID,
  installPath: INSTALL_IDENTITY,
  log,
})

// Whether the server is answering this daemon, for the automatic-hibernation
// hold (daemon/transport-progress.mjs).
const transportProgress = createTransportProgress({
  link: brokerLink,
  pendingRequests: () => machineRpc.pendingReplyCount(),
  lastMatchedReplyAt: () => machineRpc.lastMatchedReplyAt(),
})

// A live frame sent while the broker is unreachable is not kept; it is counted.
function sendDaemonMessageAttempt(obj) {
  const sent = brokerLink.send(obj)
  if (!sent) {
    daemonActivityDeliveryCounters.record(ACTIVITY_DELIVERY_STAGES.DAEMON_DROPPED, obj, 1, {
      agent: obj?.agent_id || obj?.agentId || null,
      tool: obj?.tool || null,
    })
  }
  return sent
}

const daemonServerTransport = createFleetOperationTransport({
  name: 'daemon-server',
  sendEphemeral: (_operation, payload, options) => sendDaemonMessageAttempt({
    ...payload,
    operation_id: payload?.operation_id || options.envelope.operation_id,
    fleet_operation: options.envelope,
  }),
  sendDurable: (_operation, payload, options) => sendDaemonMessageAttempt({
    ...payload,
    operation_id: payload?.operation_id || options.envelope.operation_id,
    fleet_operation: options.envelope,
  }),
})

const daemonOperationContext = new AsyncLocalStorage()

function sendMsg(obj) {
  const parent = daemonOperationContext.getStore()
  return daemonServerTransport.durable(obj?.type || 'daemon-message', obj, {
    operationId: obj?.operation_id || null,
    sender: `${MACHINE_ID}:${ACTIVE_ENV}`,
    destination: 'server',
    parentOperationId: parent?.operation_id || null,
  })
}

const PROPOSAL_ADMIT_CONFIRM_TIMEOUT_MS = 120_000

function sendMsgWithReply(obj, { timeoutMs = 15000, linkTiming = null } = {}) {
  return machineRpc.requestWithReply(obj, { timeoutMs, linkTiming })
}

function teardownWatchers({ jsonl = true, reason = 'unspecified' } = {}) {
  // This path emitted nothing, so "did teardown actually run?" was unanswerable
  // from the log -- grepping for it returned zero hits from a path that
  // definitely runs, which reads identically to "it never happened."
  //
  // That cost a real answer on 2026-07-28: across a live deploy, whether an
  // established-connection loss still tore down could only be INFERRED from the
  // code, while the never-established case was directly measurable (8 of 10
  // onClose events). Same class as slowquery.log wrapping .all()/.get() and
  // never .run() -- an instrument structurally blind to the thing it is aimed
  // at. `log.info` so it lands with no flag to set.
  log.info(`teardown watchers (${reason})${jsonl ? '' : ' [jsonl retained]'}`)
  if (jsonl) {
    jsonlIngestor.teardown()
    jsonlBindingReconciler.invalidate()
    _lastSessionWatcherRosterSig = ''
  }
  // Source watchers survive WS disconnects — they detect file changes
  // independently and queue them for the next connected window.
  terminalRpc.stopAllTerminalWatches()
}

// Gate 1 observability: correlates one daemon WS connection attempt across
// client and server logs. `connection_attempt_id` is client-minted
// (BOOT_ID:attemptSeq, never reused across a process lifetime); the server
// echoes its own ws._wsSessionId in daemon-welcome so the two can be joined
// after the fact. Content-free: no token, URL query, session/resume/terminal
// capability identifiers. Observability only — does not affect connect/retry
// behavior, does not add a self-poll, does not change delivery policy.
function traceGate1(stage, detail) {
  log.info(`[gate1-trace] ${stage} ${JSON.stringify({ ts: new Date().toISOString(), ...detail })}`)
}

let brokerConnectedAtMs = null
let brokerConnectionSeq = 0

// The hello is the first frame on every connection; the server answers it with
// daemon-welcome, which is what marks this daemon ready.
function onBrokerConnected(reconnect) {
  brokerConnectedAtMs = Date.now()
  brokerConnectionSeq += 1
  daemonActivityDeliveryCounters.record(
    ACTIVITY_DELIVERY_STAGES.DAEMON_WS_CONNECTED,
    { type: 'fleet-daemon-ws' },
    1,
    { error: `connection=${brokerConnectionSeq}${reconnect ? ' reconnect' : ''}` }
  )
  const connectionAttemptId = `${BOOT_ID}:${brokerConnectionSeq}`
  const sent = sendMsg({
    type: 'daemon-hello',
    machine_id: MACHINE_ID,
    env_name: ACTIVE_ENV,
    user: USER,
    hostname: HOSTNAME,
    version: VERSION,
    boot_id: BOOT_ID,
    install_path: INSTALL_IDENTITY,
    runtime_sha: RUNTIME_SHA,
    capabilities: {
      terminalInputAllowed: terminalRpc.capabilities.terminalInputAllowed,
    },
    source_bindings: sourceSync.bindingRecords(),
    connection_attempt_id: connectionAttemptId,
  })
  traceGate1('hello-send', {
    daemon_key: `${MACHINE_ID}:${ACTIVE_ENV}`,
    boot_id: BOOT_ID,
    connection_attempt_id: connectionAttemptId,
    sent,
  })
}

// Losing the broker connection is losing the server: tear down what depends on
// it. Records keep going into the buffer and are published on reconnect.
function onBrokerDisconnected(reason) {
  const uptimeMs = brokerConnectedAtMs == null ? null : Date.now() - brokerConnectedAtMs
  brokerConnectedAtMs = null
  daemonActivityDeliveryCounters.record(
    ACTIVITY_DELIVERY_STAGES.DAEMON_WS_DISCONNECTED,
    { type: 'fleet-daemon-ws' },
    1,
    { error: `${reason || 'unknown'}${uptimeMs == null ? '' : ` uptimeMs=${uptimeMs}`}` }
  )
  _serverReady = false
  alivenessCache.clear()
  agentStatus.invalidateIdle()
  teardownWatchers({ reason: `connection-lost:${reason || 'unknown'}` })
}

function connect() {
  transportProgress.start()
  brokerLink.start().catch(error => {
    log.error(`broker connection failed to start (${SERVER}/nats): ${error?.stack || error?.message || error}`)
  })
}

function reconcileRoster(reason) {
  _lastSessionWatcherRosterSig = reconcileDaemonRoster({
    agents,
    signature: _lastSessionWatcherRosterSig,
    reason,
    syncIdentityNames: roster => jsonlIngestor.syncIdentityNames(roster),
    syncIfRosterChanged: options => jsonlIngestor.syncIfRosterChanged(options),
    onChanged: () => {},
  })
}

function reconcileJsonlProcessBindings(reason) {
  return jsonlBindingReconciler.reconcile(reason)
    .catch(e => log.error(`syncSessionWatchers failed: ${e.stack || e.message}`))
    .then(() => {
      try {
        museServeIngest.sync(currentJsonlBindingAgents())
      } catch (e) {
        // Per-agent failures are already isolated inside sync; a throw here is
        // the binding projection itself, reported so the next reconcile retries.
        log.error(`muse serve ingest sync failed: ${e.stack || e.message}`)
      }
    })
}

_onPermissionLedgerProcessBindingChange = () => {
  if (!_serverReady) return
  reconcileJsonlProcessBindings('permission-ledger-session-binding')
}

async function handleServerMessage(msg) {
  if (machineRpc.handleReply(msg)) return
  if (shutdownStarted) {
    if (msg.type === 'rpc') return handleRpc(msg)
    return
  }
  if (msg.type === 'head-changed' || msg.type === 'HeadChanged') {
    try {
      await sourceSync.headChanged(msg.project, msg.revision || msg.sourceRevision || null)
    } catch (error) {
      // The executor closes before the broker during planned shutdown. An
      // interrupted head notification is not a Git failure to report.
      if (error?.code === 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE' && error.reason === 'closed') return
      throw error
    }
    return
  }
  if (msg.type === 'project-metadata-changed') {
    if (!sourceSync.boundProjectNames().includes(msg.project)) return
    serverProjects = await loadLocallyBoundProjects()
    if (shutdownStarted) return
    applyProjectWorldOwnership('project-metadata-changed')
    return
  }
  if (msg.type === 'daemon-welcome') {
    const currentAttemptId = `${BOOT_ID}:${brokerConnectionSeq}`
    traceGate1('welcome-received', {
      daemon_key: `${MACHINE_ID}:${ACTIVE_ENV}`,
      boot_id: BOOT_ID,
      connection_attempt_id: currentAttemptId,
      server_ws_session_id: msg.server_ws_session_id || null,
      echoed_connection_attempt_id: msg.connection_attempt_id || null,
    })
    if (msg.connection_attempt_id && msg.connection_attempt_id !== currentAttemptId) return
    _serverReady = true
    serverProjects = await loadLocallyBoundProjects()
    if (shutdownStarted) return
    applyProjectWorldOwnership('daemon-welcome')
    for (const project of msg.projects || msg.project_heads || []) {
      const name = project.name || project.project
      const revision = project.sourceRevision || project.revision || project.head || null
      if (name && revision) await sourceSync.headChanged(name, revision)
      if (shutdownStarted) return
    }
    applyDaemonGrants(permissionLedger, daemonSpawnConfig)
    log.info(`connected work received: ${projects.length} projects`)
    sendActivityDeliveryMetrics('daemon-welcome')
    await reconcileJsonlProcessBindings('daemon-welcome')
    if (shutdownStarted) return
    agentLiveness.declareAll()
    agentStatus.declareActivity()
    await agentLiveness.checkAll()
    if (shutdownStarted) return
    // The status machine's own first sweep, beside liveness's. A welcome
    // arrives on every reconnect as well as at boot, and arming here stamps
    // the linger clock when observation becomes possible rather than before
    // the connection exists.
    log.info(`agent status watcher sync: armed=${await agentStatus.armAllObservable()}`)
    if (shutdownStarted) return
    // Interaction modes: make sure every live enforced agent bound to THIS daemon
    // has a mode file. `daemon-welcome` fires on first connect and on every
    // reconnect, so this covers the launchd restart.
    //
    // This is the LOCAL half of a two-source design, not a fallback standing in
    // for the server: the server's agents row is the authority and overrides
    // whatever this leaves (via sync-agent-interaction-modes), but a daemon can
    // come back before any server-side mode exists, and the gate hook denies
    // every call when the file is absent. Idempotent — an existing mode is kept,
    // so it can never promote an agent out of Talk.
    //
    // Scoped to live tmux sessions and enforced harnesses (`claude`, `codex`,
    // `muse`, `agy`) so historical dead/hibernating bound rows are not swept.
    try {
      const runtimeProbe = await listRuntimeSessionNames({ tmuxSocket: TMUX_SOCKET })
      if (shutdownStarted) return
      if (!runtimeProbe.probed) {
        throw new Error(`live runtime probe failed: ${runtimeProbe.uncertain.join('; ')}`)
      }
      const liveSessions = new Set(runtimeProbe.names)
      const bindings = permissionLedger.listProcessBindingSummaries()
        .filter(row =>
          row.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}`
          && isEnforcedHarness(row.sessionKind)
          && row.tmuxSession
          && liveSessions.has(row.tmuxSession),
        )
        .map(row => ({ fleetId: row.id, harness: row.sessionKind }))
      const ensured = withLocalAgentIdResolver(resolveLocalAgentId =>
        ensureModesForLiveAgents(bindings, { resolveLocalAgentId }),
      )
      const wrote = ensured.filter(row => row.written?.length).length
      const failed = ensured.filter(row => row.error).length
      const skipped = ensured.filter(row => row.skipped).length
      log.info(`interaction modes: ${ensured.length} live enforced agents on this daemon, ${wrote} mode files written, ${ensured.length - wrote - failed - skipped} already present${skipped ? `, ${skipped} skipped` : ''}${failed ? `, ${failed} failed` : ''}`)
    } catch (error) {
      // Never fatal to the welcome: a daemon that cannot write mode files is a
      // daemon whose agents get a denying gate with a message naming the path
      // and the repair, which is the designed failure. Refusing to come up
      // would turn that into no agents at all.
      log.warn(`interaction modes: re-ensure on welcome failed: ${error?.message || error}`)
    }
    jsonlIngestor.resumeAfterServerReady()
    jsonlIngestor.startMuseHistoricalBackfill()
    jsonlIngestor.retryPendingNativeSubagents()
    gooseSupervisor.startActivityPolling()
    agySupervisor.startActivityPolling()
    promptPlan.startAutoAcceptSweep()
    log.info(`daemon-ready pid=${process.pid} server=${SERVER} machine_id=${MACHINE_ID} env_name=${ACTIVE_ENV} projects=${projects.length} watchers=started`)
    return
  }
  // A server that started after this daemon's last hello asks for one; the
  // broker connection never dropped, so nothing else would send it.
  if (msg.type === 'daemon-hello-please') {
    onBrokerConnected(true)
    return
  }
  if (msg.type === 'daemon-evict') {
    // Every daemon on the address reads this frame (daemon/evict-notice.mjs).
    const notice = evictNoticeFor(msg, { bootId: BOOT_ID, installPath: INSTALL_IDENTITY })
    if (notice === 'refused') {
      log.error(`daemon address refused by the server: ${msg.reason || 'held by another daemon'} (held by boot_id=${msg.held_by_boot_id ?? '?'}) — exiting`)
      shutdown('refused-by-server', exitCodeForEvictNotice(notice))
      return
    }
    if (notice === 'replaced') {
      log.warn(`evicted by newer daemon (boot_id=${msg.replaced_by_boot_id}) — exiting`)
      shutdown('evicted-by-newer-daemon')
    }
    return
  }
  if (msg.type === 'rpc') {
    handleRpc(msg)
    return
  }
  // Unknown message — ignore for forward compatibility.
}

// ---------- lifecycle ----------

if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true })

// INVARIANT: at most one fleet-daemon per active environment on this machine.
// This is the PRIMARY, STRUCTURAL guard — an environment-keyed exclusive OS lock
// that a second daemon targeting the same environment (from ANY install/worktree) fails to
// acquire and so REFUSES to start BEFORE it opens any WS to the server. The old
// check here was a racy PID-file existence test; the server-side machine_id lease
// (still in place, see the 'daemon-evict' handler) is now only defense-in-depth,
// because the loser never gets far enough to be evicted. The kernel releases the
// lock automatically when the holder dies, so a crashed daemon's lock is
// reclaimed with no stale-pid bookkeeping.
const _ourInstallPath = fileURLToPath(import.meta.url)
const _lock = acquireSingletonLock({ lockPath: LOCK_FILE, installPath: _ourInstallPath, origin: SERVER })
if (!_lock.ok) {
  const h = _lock.holder || {}
  log.error(
    `another fleet-daemon already holds the environment lock ${LOCK_FILE} for ${ACTIVE_ENV} (${SERVER}) ` +
    `(holder pid=${h.pid ?? '?'} install=${h.installPath ?? '?'} origin=${h.origin ?? '?'}); ` +
    `refusing to start this one (${_ourInstallPath}). At most one daemon per environment.`,
  )
  process.stderr.write(
    `fleet-daemon: refusing to start — environment lock for ${ACTIVE_ENV} (${SERVER}) held by pid=${h.pid ?? '?'} ` +
    `(${h.installPath ?? 'unknown install'}). At most one daemon per environment.\n`,
  )
  process.exit(1)
}
// Keep the lock fd referenced for the process lifetime; closing/exiting releases it.
const _singletonLockFd = _lock.fd
void _singletonLockFd

try { fs.writeFileSync(PID_FILE, String(process.pid)) } catch (e) { log.warn(`failed to write PID file: ${e.message}`) }

let shutdownStarted = false
async function shutdown(signal, exitCode = 0) {
  if (shutdownStarted) return
  shutdownStarted = true
  http2Recovery.close()
  _serverReady = false
  // Log WHY we're dying so the next post-mortem isn't a scavenger hunt.
  log.info(`shutdown via ${signal || 'unknown'} signal; saving cursors and exiting`)
  // Invalidate source-watch work before yielding; accepted activity can still
  // reach the durable broker buffer while the final Agy sweep winds down.
  const sourcesClosed = sourceSync.closeAll().catch(error => {
    exitCode = exitCode || 1
    log.warn(`source shutdown failed: ${error?.message || error}`)
  })
  void daemonGitExecutor.close(signal || 'shutdown')
  // Keep the durable transport available until Agy's final settled prose is
  // buffered, as with the former synchronous flush. Then bound broker close.
  try { await agySupervisor?.stopActivityPolling?.() } catch (error) {
    exitCode = exitCode || 1
    log.warn(`agy final activity flush failed: ${error?.message || error}`)
  }
  await sourcesClosed
  jsonlIngestor.shutdown()
  editOperationStore.close()
  teardownWatchers({ jsonl: false, reason: 'shutdown' })
  unlinkPidfileIfOwnPid(PID_FILE, process.pid)
  // Say goodbye so the server marks this daemon gone now rather than after
  // missed heartbeats; bounded, because shutdown must not hang on the network.
  const exit = () => process.exit(exitCode)
  setTimeout(exit, 2000).unref?.()
  brokerLink.close().then(exit, exit)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGHUP', () => shutdown('SIGHUP'))
// The daemon logs to its stdout and stderr. When those are a pipe whose reader
// has gone (a test runner or other parent that started it and died), every
// write fails with EPIPE. Logging that failure writes to the same dead pipe,
// which fails again: a daemon orphaned this way spun at 90% CPU, grew past
// 1 GB, and never reached its SIGTERM handler. Nothing can read those
// streams any more, so a write that fails for that reason is dropped. Node
// ignores SIGPIPE by default, which keeps the daemon alive on a broken pipe;
// a listener that logged it fed the same loop.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error) => {
    if (error?.code === 'EPIPE') return
    throw error
  })
}
// Catch every cause-of-death we can intercept. SIGKILL and SIGSTOP can't
// be handled, but logging the rest narrows the post-mortem dramatically.
for (const sig of ['SIGQUIT', 'SIGABRT', 'SIGUSR1', 'SIGUSR2', 'SIGBUS', 'SIGSEGV', 'SIGFPE']) {
  try {
    process.on(sig, () => {
      log.error(`received ${sig} — exiting`)
      process.exit(1)
    })
  } catch { /* some signals can't be handled on this platform */ }
}
process.on('uncaughtException', (e) => {
  log.error(`uncaught: ${e.stack || e.message}`)
})
process.on('unhandledRejection', (e) => {
  log.error(`unhandled rejection: ${e?.stack || e?.message || e}`)
})
// Also log the regular `exit` event so silent process exits get a trace.
process.on('exit', (code) => {
  log.info(`process exit (code=${code})`)
})

// Heartbeat: lets the post-mortem distinguish "died at startup" from
// "died mid-life". If the log shows a heartbeat right before silence and
// no exit trace, it's SIGKILL or equivalent. If startup never reached the
// first heartbeat, the crash is in init. Once a minute is plenty.
const HEARTBEAT_INTERVAL_MS = 60_000
let _heartbeatTimer = null
function startHeartbeat() {
  if (_heartbeatTimer) return
  _heartbeatTimer = setInterval(() => {
    const mem = process.memoryUsage()
    log.info(`heartbeat pid=${process.pid} rss=${(mem.rss / 1e6).toFixed(1)}MB heap=${(mem.heapUsed / 1e6).toFixed(1)}MB uptime=${Math.round(process.uptime())}s`)
  }, HEARTBEAT_INTERVAL_MS).unref?.() || _heartbeatTimer
}

log.info(`fleet-daemon ${VERSION} starting pid=${process.pid}`)
log.info(`  server      = ${SERVER}`)
log.info(`  machine_id  = ${MACHINE_ID}`)
log.info(`  env_name    = ${ACTIVE_ENV}`)
log.info(`  boot_id     = ${BOOT_ID}`)
log.info(`  user        = ${USER}@${HOSTNAME}`)
// The local runtime is one tree: daemon, MCP server, launcher, and hooks all
// load from the checkout this process started from. When daemon.yaml declares
// environments.<env>.runtimeRoot, starting from anywhere else is the hidden
// second-runtime bug — refuse, naming both trees. Undeclared environments keep
// the standing module-location behavior (installed boxes are untouched).
{
  const actualRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const { runtimeRoot, declared } = getRuntimeRoot(ACTIVE_ENV, actualRoot)
  const verdict = checkRuntimeRoot({ declared, configuredRoot: runtimeRoot, actualRoot })
  if (!verdict.ok) {
    log.error(verdict.message)
    process.exit(1)
  }
  log.info(`  runtime     = ${actualRoot}${declared ? ' (declared)' : ''}`)
  log.info(runtimeStampLine({ sha: RUNTIME_SHA, root: actualRoot, env: ACTIVE_ENV }))
}
startHeartbeat()
// Bots are independent, launchd-owned services (bots.yaml) — the daemon no
// longer starts a bot-supervisor.
agentStatus.start()
setInterval(() => {
  agentLiveness.checkAll().catch(error => log.warn(`liveness sweep failed: ${error?.message || error}`))
}, getStatusScanMs()).unref?.()
// P1: unjoined mints past the launch-latency grace get a process-grounded
// verdict. Five minutes: the grace is ten, so the first verdict lands within
// ~15min of a mint that never joins; long-unjoined rows emit on the first
// sweep after deploy.
setInterval(() => {
  sweepNeverJoinedMints().catch(error => log.warn(`never-joined sweep failed: ${error?.message || error}`))
}, 5 * 60 * 1000).unref?.()
// The seat reading is read at startup, not on the first request: a mint right
// after a restart then has one to refuse on. In the background; never awaited.
cachedSeatUsage()
connect()
