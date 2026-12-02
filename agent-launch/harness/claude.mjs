import fs from 'fs'
import { execFile } from 'child_process'
import path from 'path'
import { promisify } from 'util'
import { resolveTranscript } from '../../agent-runtime/resolve-transcript.mjs'
import { ledgerSessionId } from '../../agent-runtime/ledger-session-tail.mjs'
import { activeEnvName, gitAuthorEnv } from '../identity.mjs'
import { repoRoot } from '../identity.mjs'
import { resolveClaudeModel, resolveClaudeModelSelection } from '../models.mjs'
import { playwrightMcpAllowedForGrant, playwrightMcpBrowserArgs } from '../playwright-mcp-browser.mjs'
import { resolveHarnessLaunchOptions } from '../permissions.mjs'
import { dnsAliasPreloadPath } from './dns-alias-preload.mjs'
import { claudeJsonlPathAcrossCenters } from '../resume.mjs'
import { exactTmuxWindowTarget } from '../../shared/tmux-target.mjs'
import { SYSTEM_MARKER } from '../../shared/terminal-system-markers.mjs'
import { soleOwnedRuntime } from '../process-tree.mjs'
import { managedMcpCommand } from '../../shared/managed-mcp.mjs'
import { agentHookCommand, writeHookAuthHeader } from './agent-hook-command.mjs'
import { agentModeHookPath, hookNodePath, nativeSpawnHookCommand } from './lane-hooks.mjs'
import { stableRuntimePath } from '../stable-runtime-path.mjs'

// Marked as a system message: the daemon types this into the terminal at spawn,
// and an unmarked line there reads back as something Skip typed — 328 rows of
// this prompt are stored in his history as him.
const LOGIN_PROMPT = `${SYSTEM_MARKER} Call login() with the tlda MCP server. Then call inbox() to check for a pending task.`
const FENCE_TMP_ROOT = '/tmp/tlda-fence-env'
const execFileP = promisify(execFile)

function sq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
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

function mcpConfig({ env = process.env, permissionGrant = null } = {}) {
  return {
    mcpServers: {
      tlda: {
        type: 'stdio',
        ...managedMcpCommand({ envName: activeEnvName(null, env) }),
      },
      // Browser flags from the shared resolver (same list muse spawns
      // with): bare the server defaults to the `chrome` channel and
      // every tool call fails on machines without installed Chrome.
      // Withheld outright for denied grants (math): the entry is absent,
      // so no server spawns and no browser tool is advertised.
      ...(playwrightMcpAllowedForGrant(permissionGrant) ? {
        playwright: {
          type: 'stdio',
          command: process.execPath,
          args: [stableRuntimePath(path.join(repoRoot(), 'node_modules', '@playwright', 'mcp', 'cli.js')), ...playwrightMcpBrowserArgs({ env })],
        },
      } : {}),
    },
  }
}

export function loginPrompt() {
  return LOGIN_PROMPT
}

export function resolveModel(model, options = {}) {
  return resolveClaudeModel(model, options)
}

export function resolveModelSelection(model, options = {}) {
  return resolveClaudeModelSelection(model, options)
}

export const HOOK_TIMEOUT_SECONDS = 30
// A UserPromptSubmit hook holds the person's prompt until it finishes, so its
// limit is the longest they can be made to wait on a loaded box. Skip,
// 2026-11-10 4:50 AM, with the Mini at load 37: "DO YOU THINK YOUR STUPID
// FUCKING HOOKS ARE MAYBE SLOWING MY WORK DOWN". The prompt hooks only fetch
// the presence line and post a nudge; losing one on a slow box costs nothing
// the next hook does not recover.
export const PROMPT_HOOK_TIMEOUT_SECONDS = 3

export function buildCmd({
  fleetId,
  localAgentId,
  tmuxSession,
  model,
  effort,
  name,
  api,
  dnsAlias = null,
  resumeId = null,
  freshSessionId = null,
  includePrompt = true,
  env = process.env,
  config = {},
  harnessOptions = null,
  permissionGrant = null,
} = {}) {
  const effectiveHarnessOptions = harnessOptions && Object.keys(harnessOptions).length
    ? harnessOptions
    : resolveHarnessLaunchOptions({ config, harness: 'claude', model })
  const launchEnv = { ...(effectiveHarnessOptions.env || {}) }
  // Meta-routed Claude launches (model id `muse-*`) authenticate exactly the
  // way the muse harness does: the credential comes from the deployment
  // environment, never from model configuration, and a fleet launch agrees
  // with that decision against whatever a login shell would inject — every
  // pane runs under `zsh -lc`, which sources the operator profile. Scoped to
  // Meta-routed models so Anthropic-routed launches behave byte-identically.
  const fleet = !!(fleetId || localAgentId)
  const openRouterRouted = /^https:\/\/openrouter\.ai\/api\/?$/i.test(String(launchEnv.ANTHROPIC_BASE_URL || ''))
  const deepSeekRouted = /^https:\/\/api\.deepseek\.com\/anthropic\/?$/i.test(String(launchEnv.ANTHROPIC_BASE_URL || ''))
  const metaRouted = !openRouterRouted && !deepSeekRouted && /^muse-/i.test(String(model || ''))
  let shellPrefix = ''
  if (metaRouted || openRouterRouted || deepSeekRouted) {
    for (const key of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'META_API_KEY', 'OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY']) {
      if (Object.hasOwn(launchEnv, key)) throw new Error('Provider credentials must come from the deployment environment, not daemon model configuration')
    }
    const providerKey = openRouterRouted ? 'OPENROUTER_API_KEY' : (deepSeekRouted ? 'DEEPSEEK_API_KEY' : 'META_API_KEY')
    const deploymentKey = typeof env[providerKey] === 'string' && env[providerKey] ? env[providerKey] : ''
    if (fleet) {
      if (!deploymentKey) throw new Error(`Muse authentication is missing for Claude-routed launch; set ${providerKey} in the deployment environment`)
      launchEnv.ANTHROPIC_AUTH_TOKEN = deploymentKey
      // The deployment key is the auth decision; the operator's own
      // Anthropic credentials must not ride along through the login shell.
      shellPrefix = openRouterRouted || deepSeekRouted
        ? 'unset ANTHROPIC_API_KEY; unset CLAUDE_CODE_OAUTH_TOKEN; unset META_API_KEY; '
        : 'unset ANTHROPIC_API_KEY; unset CLAUDE_CODE_OAUTH_TOKEN; '
    } else if (deploymentKey) {
      launchEnv.ANTHROPIC_AUTH_TOKEN = deploymentKey
    }
  }
  const parts = [
    ...Object.entries(launchEnv).map(([key, value]) => `${key}=${sq(value)}`),
    ...(fleetId ? [`FLEET_ID=${sq(fleetId)}`] : []),
    ...(localAgentId ? [`FLEET_LOCAL_ID=${sq(localAgentId)}`] : []),
    ...(localAgentId ? [`FLEET_MINT_ID=${sq(localAgentId)}`] : []),
    `FLEET_TMUX_SESSION=${sq(tmuxSession)}`,
    'FLEET_HARNESS=claude',
    'CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1',
  ]
  // Fresh spawn names can still be tentative before server confirm/rename;
  // GIT_AUTHOR_EMAIL carries the stable fleet id for authoritative attribution.
  parts.push(...gitAuthorEnv(fleetId || localAgentId, name).map(v => sqEnv(v)))
  const readableLocalCert = path.join(process.env.HOME || '', '.config', 'tlda', 'localhost+2.pem')
  if (fs.existsSync(readableLocalCert)) {
    const fenceCert = path.join(FENCE_TMP_ROOT, 'localhost-ca.crt')
    try {
      fs.mkdirSync(FENCE_TMP_ROOT, { recursive: true })
      fs.copyFileSync(readableLocalCert, fenceCert)
      parts.push(`NODE_EXTRA_CA_CERTS=${sq(fenceCert)}`)
    } catch {
      // The fence may deliberately deny *.pem secrets. TLS validation is already
      // disabled for this local/tailscale dev path below, so do not point Node
      // at an unreadable cert and turn startup into an EPERM loop.
    }
  }
  parts.push('NODE_TLS_REJECT_UNAUTHORIZED=0')
  if (name) parts.push(`FLEET_NAME=${sq(name)}`)
  if (env.TLDA_MACHINE_ID) parts.push(`TLDA_MACHINE_ID=${sq(env.TLDA_MACHINE_ID)}`)
  const configName = activeEnvName(config, env)
  if (configName) parts.push(`TLDA_ENV=${sq(configName)}`)
  if (env.TLDA_MACHINE_ID && configName) parts.push(`FLEET_DAEMON_KEY=${sq(`${env.TLDA_MACHINE_ID}:${configName}`)}`)
  // The server's address, so a hook need not load the config (and its yaml
  // parser) to find it: bin/education-hook.mjs runs on every edit.
  if (api) parts.push(`TLDA_FLEET_API=${sq(api)}`)
  for (const [key, value] of passthroughConfigEnv(env)) parts.push(`${key}=${sq(value)}`)
  // A center-selected token (Team account) must override the login shell's
  // default fleet token; routed launches above already unset this variable
  // and take their credential from their own provider key instead.
  if (!metaRouted && !openRouterRouted && !deepSeekRouted && typeof env.CLAUDE_CODE_OAUTH_TOKEN === 'string' && env.CLAUDE_CODE_OAUTH_TOKEN) {
    parts.push(`CLAUDE_CODE_OAUTH_TOKEN=${sq(env.CLAUDE_CODE_OAUTH_TOKEN)}`)
  }
  const dnsAliasPreload = dnsAlias ? dnsAliasPreloadPath() : null
  if (dnsAlias && dnsAliasPreload) {
    parts.push(`NODE_OPTIONS=${sq(`--require=${dnsAliasPreload}`)}`)
    parts.push(`TLDA_NODE_DNS_ALIAS_HOST=${sq(dnsAlias.host)}`)
    parts.push(`TLDA_NODE_DNS_ALIAS_ADDR=${sq(dnsAlias.address)}`)
  }
  parts.push('claude')
  // Interaction-mode gate. Catch-all matcher, like the status hook below it:
  // Talk has to be able to refuse EVERY tool, so enumerating tool names here
  // would leave a hole every time a tool is added. The hook reads one local
  // file and fails closed; it never calls the server.
  const modeHook = agentModeHookPath()
  const modeHookEntry = {
    matcher: '',
    hooks: [{ type: 'command', command: `${hookNodePath()} ${modeHook}`, timeout: 5 }],
  }
  // Every hook is one curl to the server's /api/fleet/agent-hook
  // (agent-hook-command.mjs, server/lib/agent-hook.mjs). The status edges
  // (PreToolUse / Stop / StopFailure) reach the daemon's machines, which the
  // pane scrape also feeds: authoritative where they fire, silent where they
  // don't. PermissionDenied is deliberately not installed: permission state
  // is continuously observable in the pane and only transition-visible to a
  // hook, so the pane owns it. SessionStart, UserPromptSubmit and PreToolUse
  // bring back the presence line (server/lib/presence-context.mjs), and
  // UserPromptSubmit the native-subagent delivery obligations. PreToolUse,
  // Stop and StopFailure run in the background: a tool or the end of a turn
  // never waits on them, and PreToolUse's line still reaches the agent before
  // its next request.
  //
  // curl bounds its own request at 2 s, inside the prompt hook's 3 s limit
  // (PROMPT_HOOK_TIMEOUT_SECONDS); the other hooks keep HOOK_TIMEOUT_SECONDS.
  const hookCommand = agentHookCommand({
    api,
    fleetId,
    dnsAlias,
    headerFile: fleetId ? writeHookAuthHeader() : null,
  })
  const hookEntry = ({ async = false, timeout = HOOK_TIMEOUT_SECONDS } = {}) => ({
    matcher: '',
    hooks: [{
      type: 'command',
      command: hookCommand,
      timeout,
      ...(async ? { async: true } : {}),
    }],
  })
  // The mode gate runs FIRST: a denied call should not be reported as
  // started. Claude runs every matching PreToolUse entry, so the status
  // hook still observes the attempt. A non-fleet launch with neither a server
  // nor a fleet identity installs no hooks at all.
  const preToolEntries = [
    ...(fleet ? [modeHookEntry] : []),
    ...(fleet ? [{ matcher: '^(Agent|Task)$', hooks: [{ type: 'command', command: nativeSpawnHookCommand(), timeout: 15 }] }] : []),
    ...(hookCommand ? [hookEntry({ async: true })] : []),
  ]
  if (hookCommand || preToolEntries.length > 0) {
    parts.push(`--settings ${sq(JSON.stringify({
      hooks: hookCommand ? {
        UserPromptSubmit: [hookEntry({ timeout: PROMPT_HOOK_TIMEOUT_SECONDS })],
        SessionStart: [hookEntry()],
        PreToolUse: preToolEntries,
        Stop: [hookEntry({ async: true })],
        StopFailure: [hookEntry({ async: true })],
      } : {
        PreToolUse: preToolEntries,
      },
    }))}`)
  }
  appendLaunchFlags(parts, effectiveHarnessOptions)
  parts.push(`--mcp-config ${sq(JSON.stringify(mcpConfig({ env: { ...env, ...launchEnv, TLDA_ENV: configName }, permissionGrant })))}`)
  if (resumeId) parts.push(`--resume ${sq(resumeId)}`)
  else if (freshSessionId) parts.push(`--session-id ${sq(freshSessionId)}`)
  parts.push(`--model ${sq(model)}`)
  if (effort) parts.push(`--effort ${sq(effort)}`)
  // Permission flags (--dangerously-skip-permissions / --permission-mode) are NOT
  // derived here; they come from the configured harness options via appendLaunchFlags
  // above, exactly like the codex sandbox flag. The fence (region-set lease) is the
  // security; the classifier flag is the operator's configured choice.
  if (includePrompt) parts.push(sq(loginPrompt()))
  return `${shellPrefix}${parts.join(' ')}`
}

function sqEnv(entry) {
  const [key, ...rest] = String(entry).split('=')
  return `${key}=${sq(rest.join('='))}`
}

export function resumeId(handle) {
  return handle?.sessionId || null
}

// Exactly one owned runtime, or nothing: two under one pane means the pane is
// not evidence about which session belongs to this agent.
const CLAUDE_RUNTIME = /(?:^|\s|[/\\])claude(?:\.exe)?(?:\s|$)/

export async function resolveLiveSessionIdentity({ agent, tmuxSession, tmuxArgs = [], tmuxSocket = null, projectsBase = null, now = Date.now, _deps = {} } = {}) {
  const run = _deps.execFile || execFileP
  const resolve = _deps.resolveTranscript || resolveTranscript
  const read = _deps.readFileSync || fs.readFileSync
  if (!tmuxSession) return null
  const prefix = tmuxSocket ? ['-S', tmuxSocket] : tmuxArgs
  let paneOut
  try {
    ;({ stdout: paneOut } = await run('tmux', [...prefix, 'list-panes', '-t', exactTmuxWindowTarget(tmuxSession), '-F', '#{pane_pid}'], { timeout: 3000, encoding: 'utf8' }))
  } catch { return null }
  const panePids = paneOut.trim().split('\n').filter(Boolean)
  if (!panePids.length) return null
  let psOut
  try {
    ;({ stdout: psOut } = await run('ps', ['-eo', 'pid,ppid,args'], { timeout: 5000, encoding: 'utf8' }))
  } catch { return null }
  const owned = soleOwnedRuntime(panePids, psOut, args => CLAUDE_RUNTIME.test(args))
  if (!owned) return null
  const pid = owned.pid
  const launchTs = Date.parse(agent?.registered_at || '') || (now() - 60_000)
  const expectedSessionId = agent?.session_id || null
  const baseOptions = projectsBase ? { projectsBase } : {}
  // A known session id names its transcript file exactly (the filename IS the
  // id), so look that file up before searching: a lookup is not a guess, and
  // it is the only claude path that works when the runtime holds no transcript
  // descriptor open or writes under an isolated CLAUDE_CONFIG_DIR.
  let jsonlPath = expectedSessionId ? claudeJsonlPathAcrossCenters(expectedSessionId, baseOptions) : null
  if (!jsonlPath) {
    jsonlPath = await resolve({
      pid,
      kind: 'claude',
      agent,
      launchTs,
      ...(expectedSessionId ? {
        acceptTranscript: candidate => path.basename(candidate, '.jsonl') === expectedSessionId,
        findFallbackTranscript: () => claudeJsonlPathAcrossCenters(expectedSessionId, baseOptions),
      } : {}),
    })
  }
  if (!jsonlPath) return null
  const sessionId = ledgerSessionId({ harness_kind: 'claude', jsonl_path: jsonlPath }) || path.basename(jsonlPath, '.jsonl')
  // Observed means a transcript record, not a path: a file can exist and be
  // empty, and existence proves a launch attempt while a record proves a
  // worker. An unreadable or recordless transcript is not-yet, not failure —
  // the polling loop keeps waiting and the sweep retries after it gives up.
  let model = null
  let cwd = agent?.cwd || null
  let observedRecord = false
  try {
    for (const line of read(jsonlPath, 'utf8').split(/\r?\n/).slice(0, 200)) {
      if (!line) continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      observedRecord = true
      if (!cwd && typeof entry.cwd === 'string') cwd = entry.cwd
      const value = entry?.model || entry?.message?.model || entry?.payload?.model
      if (typeof value === 'string' && value.trim()) { model = value.trim(); break }
    }
  } catch { return null }
  if (!observedRecord) return null
  return { sessionId, jsonlPath, model, cwd }
}
