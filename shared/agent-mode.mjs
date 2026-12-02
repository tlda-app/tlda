/**
 * Interaction modes: the one canonical policy.
 *
 * Three modes:
 *   talk  — conversation only. No tools beyond the participation set.
 *   look  — read-only investigation. No edit, no build, no git-state change.
 *   write — authorized execution, subject to every existing guard.
 *
 * The mode is read from a per-agent file the daemon writes. The hook that
 * enforces it is a separate short-lived process, so everything here is pure and
 * synchronous: no network, no imports that boot a server.
 *
 * FAIL CLOSED. A missing, unreadable, malformed, or unrecognised input denies
 * the call and names the fault. That is the inverse of bin/education-hook.mjs,
 * which fails open on purpose; a mode that fails open silently becomes Write.
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import { TOOL_MUTATION_CLASS } from './agent-mode-tools.mjs'

export const MODES = Object.freeze(['talk', 'look', 'write'])
export const DEFAULT_MINT_MODE = 'write'
export const ENFORCED_HARNESSES = Object.freeze(['claude', 'codex', 'muse', 'agy'])

export function isEnforcedHarness(harness) {
  return ENFORCED_HARNESSES.includes(String(harness || '').trim().toLowerCase())
}

// Mode labels, for the UI and for block messages.
export const MODE_LABELS = Object.freeze({
  talk: "Let's talk",
  look: 'Go look',
  write: 'Go write',
})

// Glyphs for the mode, shown on an agent's name in chat.
// Egyptian hieroglyphs, as text, in
// `Noto Sans Egyptian Hieroglyphs` — verified present in the system font at
// /System/Library/Fonts/Supplemental/NotoSansEgyptianHieroglyphs-Regular.ttf.
// Single constants on purpose: if one does not render, report it rather than
// substituting another symbol.
//
//   talk  A2  (U+13001) — the man with hand to mouth
//   write M17 (U+131CB) — the flowering reed, the `j` sign
//   look  D4  (U+13079) — the eye
export const MODE_GLYPHS = Object.freeze({
  talk: '\u{13001}',
  look: '\u{13079}',
  write: '\u{131CB}',
})
export const MODE_GLYPH_FONT = 'Noto Sans Egyptian Hieroglyphs'

export function modeDir(env = process.env) {
  return path.join(env.HOME || os.homedir(), '.config', 'tlda', 'agent-modes')
}

export function modeFilePath(fleetId, env = process.env) {
  // One file per agent identity. The id is used as a filename, so anything that
  // could escape the directory disqualifies it rather than being sanitised into
  // something that looks valid.
  const id = String(fleetId || '')
  if (!id || id.includes('/') || id.includes('\\') || id === '.' || id === '..') return null
  return path.join(modeDir(env), `${encodeURIComponent(id)}.json`)
}

/**
 * The ids a mode file may be named by, most authoritative first.
 *
 * FLEET_ID is NOT always present at launch. `claude.mjs:131` sets it only
 * `...(fleetId ? ... : [])`, because a fresh mint's server id is not resolved
 * until after the command is built, while FLEET_LOCAL_ID / FLEET_MINT_ID are
 * set whenever a local id exists. A gate keyed on FLEET_ID alone therefore
 * denies every call made by a freshly minted agent whose server registration
 * has not landed — an agent bricked at birth, which is the outcome the
 * Write-at-mint default exists to prevent.
 *
 * The same precedence already has a precedent two lines below that one:
 * gitAuthorEnv(fleetId || localAgentId, ...), for the same reason.
 */
export function modeIdentityCandidates(env = process.env) {
  return [env.FLEET_ID, env.FLEET_LOCAL_ID, env.FLEET_MINT_ID]
    .map(v => String(v || '').trim())
    .filter(Boolean)
}

/**
 * Read the mode for whichever of this process's identities has a file.
 * Returns the first hit. `missing` only when NONE of them resolves, so a
 * mid-mint rename cannot read as a fault.
 */
export function readModeForEnv({ env = process.env, readFileSync = fs.readFileSync } = {}) {
  const candidates = modeIdentityCandidates(env)
  if (!candidates.length) {
    return { fault: 'no-identity', detail: 'none of FLEET_ID, FLEET_LOCAL_ID or FLEET_MINT_ID is set in this process' }
  }
  // EVERY identity is read, not just the first that answers.
  //
  // Taking the first used to mean the fleet-id file silently overrode the
  // local-id file: the daemon re-ensure could write a
  // fleet-id file saying `write` for an agent whose local-id file said `talk`,
  // and the agent then read /etc/hosts. That is the gate handing back the tools
  // the human had taken away — the one thing it exists to prevent.
  //
  // A disagreement DENIES and names both files. It is not resolved by
  // preferring one identity, and not by taking the most restrictive: the first
  // hides which file is stale, and the second would make a Talk-to-Write
  // change impossible whenever either file lagged. Both leave the real problem
  // — two files for one agent that do not agree — invisible. The writer's job
  // is to keep them equal; the reader's job is to refuse to guess when they
  // are not.
  const seen = []
  const faults = []
  for (const id of candidates) {
    const result = readMode(id, { env, readFileSync })
    if (!result.fault) { seen.push({ ...result, identity: id }); continue }
    faults.push(`${id}: ${result.fault}`)
    // A file that exists but is broken is a real fault and must not be masked
    // by an identity that happens to have none.
    if (result.fault !== 'missing') return { ...result, identity: id }
  }
  if (!seen.length) {
    return { fault: 'missing', detail: `no mode file for any identity of this process (${faults.join('; ')})`, candidates }
  }
  const distinct = [...new Set(seen.map(row => row.mode))]
  if (distinct.length > 1) {
    return {
      fault: 'identities-disagree',
      detail: seen.map(row => `${row.file} says "${row.mode}"`).join(' but '),
      modes: distinct,
      identities: seen.map(row => row.identity),
    }
  }
  return seen[0]
}

/**
 * Read an agent's mode. Returns {mode} on success, or {fault, detail} — never a
 * default. A caller that wants a mode on failure has to decide that itself, in
 * the open, rather than receiving one from here.
 */
export function readMode(fleetId, { env = process.env, readFileSync = fs.readFileSync } = {}) {
  const file = modeFilePath(fleetId, env)
  if (!file) return { fault: 'bad-identity', detail: `unusable agent id ${JSON.stringify(String(fleetId || ''))}` }
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (e) {
    return { fault: e.code === 'ENOENT' ? 'missing' : 'unreadable', detail: `${file}: ${e.message}`, file }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    return { fault: 'malformed', detail: `${file}: ${e.message}`, file }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { fault: 'malformed', detail: `${file}: expected a JSON object`, file }
  }
  if (!MODES.includes(parsed.mode)) {
    return { fault: 'unknown-mode', detail: `${file}: mode ${JSON.stringify(parsed.mode)} is not one of ${MODES.join(', ')}`, file }
  }
  return { mode: parsed.mode, revision: parsed.revision, setBy: parsed.setBy, at: parsed.at, file }
}

// Being a fleet participant is not doing work. An agent in Talk still has to be
// able to join its shell, read what it was sent, and answer — otherwise Talk is
// not "conversation only", it is an agent that cannot speak. These three are
// allowed in every mode BY DESIGN. Everything else is classified.
//
export const PARTICIPATION_TOOLS = Object.freeze(['mcp__tlda__login', 'mcp__tlda__inbox', 'mcp__tlda__chat'])

// Native tools that only read, and that Look therefore permits, across all four
// enforced harnesses (claude, codex, muse, agy).
//
// This list being incomplete makes Look MORE restrictive than intended, which
// is safe and visible. It can no longer break `write`, because write allows
// everything without consulting any of this — see decide(). That separation is
// the lesson from `ToolSearch`: an enumeration will always lag the harness, so
// nothing load-bearing may depend on it being complete.
//
// `ToolSearch` / `tool_search` read tool schemas so deferred tools stay
// callable; `Skill` / `read_skill` read instructions; `TodoWrite` /
// `update_plan` / `write_todos` mutate only the agent's own in-session list.
const NATIVE_READ_TOOLS = Object.freeze([
  // Claude
  'Read', 'Grep', 'Glob', 'NotebookRead', 'TodoWrite',
  'ToolSearch', 'Skill', 'ListAgents', 'EnterPlanMode',
  // Codex
  'read_file', 'view_image', 'update_plan', 'tool_search',
  'read_mcp_resource', 'list_mcp_resources', 'list_mcp_resource_templates',
  'get_context_remaining', 'current_time',
  // Muse
  'cat', 'search', 'glob', 'grep', 'ls', 'skill', 'read_skill', 'read_memory', 'write_todos',
  // Agy
  'view_file', 'view_file_outline', 'view_code_item',
  'grep_search', 'find_by_name', 'list_dir',
  'list_resources', 'read_resource',
])

// Shell tools across all four harnesses, routed to decideShell().
export const SHELL_TOOLS = Object.freeze([
  'Bash',           // Claude & Codex PreToolUse
  'exec_command',   // Codex
  'exec',           // Codex
  'shell',          // Codex / Muse
  'local_shell',    // Codex
  'bash',           // Muse
  'run_command',    // Agy
])

// DELIBERATELY NOT read-class, so Look denies them, and each for a reason
// rather than by omission:
//   WebFetch, WebSearch, web_search, web_fetch, fetch, search_web, read_url_content
//                         — outbound requests to third parties. Look grants
//                           no external actions, and a web read is not a
//                           project read.
//   AskUserQuestion, request_user_input*, ask_question
//                         — interrupts the human with a modal dialog, which a
//                           gated agent should not be able to do.
//   ExitPlanMode          — asks for an approval, which is an action.

// Native tools that put bytes somewhere, start work, or reach outside.
const NATIVE_WRITE_TOOLS = Object.freeze([
  // Claude
  'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash', 'Agent', 'Task',
  'KillShell', 'BashOutput', 'WebFetch', 'WebSearch', 'AskUserQuestion',
  'ExitPlanMode', 'SendMessage', 'Monitor', 'TaskStop', 'ScheduleWakeup',
  'SendFeedback', 'ReportFindings', 'Workflow', 'EndConversation',
  'CronCreate', 'CronDelete', 'CronList', 'PushNotification', 'RemoteTrigger',
  'DesignSync', 'Artifact', 'ArtifactComments', 'ArtifactData',
  // Codex
  'apply_patch', 'write_stdin', 'Code',
  'spawn_agent', 'send_input', 'send_message', 'followup_task',
  'resume_agent', 'close_agent', 'interrupt_agent', 'wait',
  'request_permissions', 'request_plugin_install',
  'request_user_input', 'request_user_input_async',
  'web_search', 'image_generation',
  // Muse
  'write', 'write_file', 'edit_file', 'patch', 'delete_file',
  'bash_input', 'code_exec',
  'add_memory', 'edit_memory',
  'subagent_spawn', 'subagent_wait', 'subagent_cancel', 'task', 'workflow',
  'cron_create', 'cron_delete', 'cron_list',
  'create_goal', 'update_goal', 'work_stop',
  'web_fetch', 'fetch',
  // Agy
  'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  'send_command_input',
  'invoke_subagent', 'define_subagent', 'manage_subagents',
  'manage_task', 'schedule', 'run_workflow', 'swarm',
  'search_web', 'read_url_content', 'ask_question',
])

/**
 * Unwrap harness-specific MCP wrappers and stdin shapes into a canonical
 * `{ toolName, toolInput }` pair before classification.
 *
 * Agy invokes lazy MCP tools via `call_mcp_tool` with
 * `{ ServerName, ToolName, Arguments }` and registers eager MCP tools as
 * `mcp_<server>_<tool>` (single underscores). Unwrapping here ensures `tlda`
 * participation and read/write rules apply identically on Agy.
 */
export function unwrapToolCall(toolName, toolInput = {}) {
  const rawName = String(toolName || '')
  const rawInput = (toolInput && typeof toolInput === 'object' && !Array.isArray(toolInput)) ? toolInput : {}
  if (rawName === 'call_mcp_tool') {
    const server = String(rawInput.ServerName ?? rawInput.serverName ?? rawInput.server ?? '').trim()
    const tool = String(rawInput.ToolName ?? rawInput.toolName ?? rawInput.tool ?? '').trim()
    if (!server || !tool) {
      return { toolName: 'call_mcp_tool', toolInput: rawInput }
    }
    const inner = rawInput.Arguments ?? rawInput.arguments ?? {}
    return {
      toolName: `mcp__${server}__${tool}`,
      toolInput: (inner && typeof inner === 'object' && !Array.isArray(inner)) ? inner : {},
    }
  }
  if (!rawName.startsWith('mcp__') && rawName.startsWith('mcp_')) {
    if (rawName.startsWith('mcp_tlda_') && rawName.length > 'mcp_tlda_'.length) {
      return { toolName: `mcp__tlda__${rawName.slice('mcp_tlda_'.length)}`, toolInput: rawInput }
    }
    const m = rawName.match(/^mcp_([A-Za-z0-9-]+)_(.+)$/)
    if (m) {
      return { toolName: `mcp__${m[1]}__${m[2]}`, toolInput: rawInput }
    }
  }
  return { toolName: rawName, toolInput: rawInput }
}

/**
 * Extract `{ toolName, toolInput }` from any of the four harnesses' PreToolUse
 * stdin payloads (`{ tool_name, tool_input }` on Claude/Codex/Muse;
 * `{ toolCall: { name, args } }` on Agy).
 */
export function normalizeHookToolCall(hookInput = {}) {
  const rawName = hookInput?.tool_name || hookInput?.toolCall?.name || ''
  const rawInput = hookInput?.tool_input ?? hookInput?.toolCall?.args ?? {}
  return unwrapToolCall(rawName, rawInput)
}

export function classifyTool(toolName, toolInput = {}) {
  if (!String(toolName || '')) return { class: 'unknown', why: 'the hook received no tool name' }
  const unwrapped = unwrapToolCall(toolName, toolInput)
  const name = unwrapped.toolName
  const args = unwrapped.toolInput
  if (name === 'call_mcp_tool') {
    return { class: 'unknown', why: 'call_mcp_tool did not specify both ServerName and ToolName' }
  }
  if (PARTICIPATION_TOOLS.includes(name)) {
    // `inbox` acknowledges the mail it returns, which is a state change — but
    // it is a change to the agent's OWN mail, and an agent that cannot clear
    // its inbox is re-nudged forever. That much is participation. `drain` is
    // not: it writes a markdown file to disk, which is work by any reading.
    if (name === 'mcp__tlda__inbox' && args?.drain) {
      return { class: 'write', why: 'inbox drain writes a markdown file to disk, which is past participation' }
    }
    return { class: 'participation', why: 'fleet participation' }
  }
  if (SHELL_TOOLS.includes(name)) return { class: 'shell', why: 'shell command' }
  if (NATIVE_READ_TOOLS.includes(name)) return { class: 'read', why: 'native read tool' }
  if (NATIVE_WRITE_TOOLS.includes(name)) return { class: 'write', why: 'native write tool' }
  if (name.startsWith('mcp__tlda__')) {
    const short = name.slice('mcp__tlda__'.length)
    const row = TOOL_MUTATION_CLASS[short]
    if (!row) return { class: 'unknown', why: `tlda tool "${short}" carries no mutates classification` }
    if (row === 'no') return { class: 'read', why: 'classified mutates: no' }
    if (row === 'yes') return { class: 'write', why: 'classified mutates: yes' }
    if (row === 'conditional') return conditionalClass(short, args)
    return { class: 'unknown', why: `tlda tool "${short}" has an unrecognised mutates value ${JSON.stringify(row)}` }
  }
  // Any other MCP server. Driving a browser mutates external state and nothing
  // here can see it, so these are write-class.
  if (name.startsWith('mcp__')) return { class: 'write', why: 'MCP tool on a server with no classification' }
  return { class: 'unknown', why: `tool "${name}" is not classified` }
}

// The tools whose mutation depends on their arguments, not their name.
// A name-based list could never get these right, which is the whole reason the
// classification is per-call.
function conditionalClass(short, toolInput) {
  if (short === 'tex_outline') {
    return ['open', 'preview'].includes(toolInput?.action) && (!toolInput.output || toolInput.output === 'context')
      ? { class: 'read', why: 'reads or previews a TeX outline in context' }
      : { class: 'write', why: 'writes a draft or commits a TeX outline' }
  }
  if (short === 'inbox') {
    // The default read acknowledges the messages it returns, and `drain` also
    // writes a file. Only the non-acking views and an explicit peek are reads.
    if (toolInput?.drain) return { class: 'write', why: 'inbox drain acknowledges and writes a file' }
    if (toolInput?.peek === true) return { class: 'read', why: 'inbox peek acknowledges nothing' }
    const view = String(toolInput?.view || '')
    if (view === 'oh fuck' || view === 'principal') return { class: 'read', why: `inbox view "${view}" is non-acking by construction` }
    return { class: 'write', why: 'inbox without peek acknowledges the messages it returns' }
  }
  if (short === 'viewer') {
    const moves = ['project', 'page', 'file', 'line'].some(k => toolInput?.[k] != null)
    return moves
      ? { class: 'write', why: "viewer with location fields moves the human's viewport" }
      : { class: 'read', why: 'viewer with no location fields is a read' }
  }
  if (short === 'subscription') {
    const action = String(toolInput?.action || 'list')
    return action === 'list'
      ? { class: 'read', why: 'subscription list is a read' }
      : { class: 'write', why: `subscription ${action} changes server state` }
  }
  if (short === 'view') {
    // Deck overview/outline return synchronous text without launching a browser;
    // slide/chapter captures prepare a browser capture on a cache miss.
    const synchronousTextOnly = (toolInput?.overview === true || toolInput?.outline === true)
      && !['range', 'title', 'slideId', 'fragments', 'annotations', 'lines', 'heading', 'state'].some(k => toolInput?.[k] != null)
    if (synchronousTextOnly) {
      return { class: 'read', why: 'view with overview or outline reads deck structure synchronously without a browser' }
    }
    return { class: 'write', why: 'view prepares a browser capture on a cache miss' }
  }
  return { class: 'unknown', why: `"${short}" is marked conditional but has no argument rule` }
}

/** What each mode permits, by class. */
const PERMITTED = Object.freeze({
  talk: Object.freeze(['participation']),
  look: Object.freeze(['participation', 'read', 'shell']),
  write: Object.freeze(['participation', 'read', 'shell', 'write']),
})

/**
 * The decision. Returns {allow: true} or {allow: false, reason}.
 * `reason` is the whole block message: it says what was refused, why, and which
 * mode would permit it — once, without nagging.
 */
export function decide({ mode, toolName, toolInput = {} }) {
  if (!MODES.includes(mode)) {
    return { allow: false, reason: `Interaction mode "${mode}" is not recognised, so the gate cannot decide. Recognised modes: ${MODES.join(', ')}.` }
  }
  // WRITE ALLOWS EVERYTHING, AND CLASSIFIES NOTHING.
  //
  // Write is the unrestricted mode, so the gate's job here is nothing, and it
  // must not be able to refuse a call for a reason of its own. The first
  // version of this classified in every mode and denied an unclassified tool
  // everywhere — which took `ToolSearch` away from every freshly minted agent
  // in `write`. `ToolSearch` is how a deferred
  // tool's schema is loaded, so those agents could not reach deferred tools at
  // all.
  //
  // Enumerating more native tools would not have fixed that: the next tool the
  // harness adds would break it again the same way. The fix is that only the
  // RESTRICTIVE modes need a classification, and only there is failing closed
  // on an unknown tool the right behaviour. In write there is nothing to fail
  // closed about.
  if (mode === 'write') return { allow: true }
  const unwrapped = unwrapToolCall(toolName, toolInput)
  const effectiveName = unwrapped.toolName || String(toolName || '')
  const effectiveInput = unwrapped.toolInput
  const klass = classifyTool(toolName, toolInput)
  if (klass.class === 'unknown') {
    return {
      allow: false,
      reason: `Refused in ${MODE_LABELS[mode]} mode: ${klass.why}. An unclassified tool denies rather than defaulting to allowed. Classify it with a \`mutates\` field on its definition and add it to shared/agent-mode-tools.mjs.`,
    }
  }
  if (klass.class === 'shell') {
    const shell = decideShell(mode, effectiveInput)
    if (!shell.allow) return shell
    return { allow: true }
  }
  if (PERMITTED[mode].includes(klass.class)) return { allow: true }
  const needed = MODES.find(m => PERMITTED[m].includes(klass.class))
  return {
    allow: false,
    reason: `Refused in ${MODE_LABELS[mode]} mode: \`${effectiveName}\` is ${klass.class}-class (${klass.why}). ${needed ? `It is permitted in ${MODE_LABELS[needed]}.` : ''} The mode is set by the human or the manager; asking for a switch is not part of doing the work.`,
  }
}

/**
 * Shell policy.
 *
 * Talk: no shell at all.
 * Look: no shell, EXCEPT a whitelisted plain `git` read. Whether an arbitrary
 *   shell string writes is not decidable from the string, so the only honest
 *   options were deny-all or a whitelist; this is the whitelist, and it is
 *   deliberately narrow. Everything not explicitly permitted is refused,
 *   including anything the parser does not fully understand.
 * Write: unrestricted here. Existing guards still apply.
 */
export function decideShell(mode, toolInput = {}) {
  if (mode === 'write') return { allow: true }
  const rawCommand = toolInput?.command ?? toolInput?.CommandLine ?? toolInput?.cmd ?? ''
  const command = typeof rawCommand === 'string' ? rawCommand : ''
  if (mode === 'talk') {
    return { allow: false, reason: `Refused in ${MODE_LABELS.talk} mode: no shell commands at all. ${MODE_LABELS.look} permits a narrow set of read-only \`git\` commands; ${MODE_LABELS.write} permits the shell.` }
  }
  const verdict = gitReadOnly(command)
  if (verdict.ok) return { allow: true }
  return {
    allow: false,
    reason: `Refused in ${MODE_LABELS.look} mode: ${verdict.why}\n\n`
      + `In ${MODE_LABELS.look} the shell is limited to a single plain read-only \`git\` command: `
      + `${GIT_SUBCOMMANDS.join(', ')}, with flags from a fixed list, no pre-subcommand flags, no redirection, no shell metacharacters, and no environment prefix. `
      + `For reading files, searching and comparing, use Read, Grep and Glob, which cannot write. `
      + `${MODE_LABELS.write} permits the shell.`,
  }
}

export const GIT_SUBCOMMANDS = Object.freeze([
  'log', 'show', 'diff', 'status', 'blame', 'rev-parse', 'ls-files', 'cat-file',
])

// Exact flags. A whitelist: a flag absent from here is refused, so a new git
// option cannot arrive already permitted.
const GIT_EXACT_FLAGS = new Set([
  '--oneline', '--stat', '--numstat', '--shortstat', '--summary',
  '--name-only', '--name-status', '--raw',
  '--graph', '--decorate', '--no-decorate', '--no-color', '--reverse',
  '--follow', '--first-parent', '--all', '--branches', '--tags', '--remotes',
  '--patch', '-p', '--no-patch', '-s', '--cached', '--staged',
  '--short', '--porcelain', '--long', '--branch', '--abbrev-ref', '--verify',
  '--quiet', '-q', '--others', '--deleted', '--modified', '--stage',
  '--ignore-all-space', '-w', '--ignore-space-change', '-b',
  '--find-renames', '-M', '--find-copies', '-C', '--no-renames',
  '--merges', '--no-merges', '--line-porcelain', '--root',
  '--word-diff', '--check', '--numbered', '--date-order', '--topo-order',
  '-t', '-e', '--batch-check', '--show-signature', '--no-walk',
  '--full-index', '--binary', '--text',
])

// Flags that take a value, given as --flag=value. The value is still subject to
// the global metacharacter refusal, so it cannot carry a command.
const GIT_VALUE_FLAG_PREFIXES = Object.freeze([
  '--max-count=', '--skip=', '--since=', '--after=', '--until=', '--before=',
  '--author=', '--committer=', '--grep=', '--format=', '--pretty=', '--date=',
  '--unified=', '--abbrev=', '--diff-filter=', '--find-renames=',
  '--find-copies=', '--contains=', '--merge-base=',
])

// Short flags that take their value as the NEXT token: `git log -n 5`. The
// attached form (`-n5`) is covered by the same set. Without this, the canonical
// spelling of a count or a line range was refused while the attached spelling
// passed, which is a whitelist that rejects the form everyone actually types.
const GIT_SHORT_VALUE_FLAGS = Object.freeze(['-n', '-L', '-U'])

// Named and refused on purpose. Each either runs an external program or
// rewrites git's own configuration, which would turn a read into execution.
const GIT_REFUSED_FLAGS = Object.freeze([
  '-c', '--output', '--output-indicator-new', '--ext-diff', '--textconv',
  '--exec-path', '--git-dir', '--work-tree', '--namespace', '--config-env',
  '--upload-pack', '--receive-pack', '--no-textconv', '-C',
])

const SHELL_METACHARACTERS = /[;&|$`<>(){}\n\r*?!\\'"]/

/**
 * Is this command a single plain read-only git invocation?
 * Returns {ok: true} or {ok: false, why}. Refuses anything it cannot fully
 * account for, so an unparsed token is a refusal rather than a pass.
 */
export function gitReadOnly(command) {
  const raw = String(command == null ? '' : command)
  if (!raw.trim()) return { ok: false, why: 'the command is empty.' }
  if (raw.length > 4096) return { ok: false, why: 'the command is longer than 4096 characters.' }
  if (SHELL_METACHARACTERS.test(raw)) {
    return { ok: false, why: 'the command contains a shell metacharacter, quote, or newline. Only a single plain command with no shell syntax is permitted.' }
  }
  const tokens = raw.trim().split(/\s+/)
  // An environment prefix is how a read becomes execution (GIT_EXTERNAL_DIFF,
  // GIT_PAGER), so the first token must be the program itself.
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
    return { ok: false, why: `the command begins with an environment assignment (${tokens[0]}). The command must start with \`git\`.` }
  }
  if (tokens[0] !== 'git') {
    return { ok: false, why: `the command runs \`${tokens[0]}\`, and only \`git\` is permitted here.` }
  }
  if (tokens.length < 2) return { ok: false, why: 'the command is bare `git` with no subcommand.' }
  // No pre-subcommand flags at all. This is what refuses -c, -C <dir>,
  // --exec-path, --git-dir and --work-tree in one rule rather than one by one.
  if (tokens[1].startsWith('-')) {
    return { ok: false, why: `\`${tokens[1]}\` appears before the subcommand. No pre-subcommand options are permitted, because they can redirect git's configuration or working tree.` }
  }
  const subcommand = tokens[1]
  if (!GIT_SUBCOMMANDS.includes(subcommand)) {
    return { ok: false, why: `\`git ${subcommand}\` is not one of the permitted read-only subcommands (${GIT_SUBCOMMANDS.join(', ')}).` }
  }
  let operandsOnly = false
  const rest = tokens.slice(2)
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (token === '--') { operandsOnly = true; continue }
    if (operandsOnly || !token.startsWith('-')) continue
    // A short flag whose value is the next token consumes it, so the value is
    // not then judged as an unknown flag.
    const shortWithValue = GIT_SHORT_VALUE_FLAGS.find(f => token === f)
    if (shortWithValue) {
      if (i + 1 >= rest.length) return { ok: false, why: `\`${token}\` expects a value and none follows it.` }
      i += 1
      continue
    }
    if (GIT_SHORT_VALUE_FLAGS.some(f => token.startsWith(f) && token.length > f.length)) continue
    if (GIT_REFUSED_FLAGS.includes(token)) {
      return { ok: false, why: `\`${token}\` is refused: it can run an external program or redirect git's configuration.` }
    }
    const refusedWithValue = GIT_REFUSED_FLAGS.find(f => f.startsWith('--') && token.startsWith(`${f}=`))
    if (refusedWithValue) {
      return { ok: false, why: `\`${refusedWithValue}\` is refused: it can run an external program or redirect git's configuration.` }
    }
    if (GIT_EXACT_FLAGS.has(token)) continue
    if (GIT_VALUE_FLAG_PREFIXES.some(p => token.startsWith(p) && token.length > p.length)) continue
    return { ok: false, why: `\`${token}\` is not in the permitted flag list. The list is a whitelist, so an option it does not name is refused.` }
  }
  return { ok: true }
}
