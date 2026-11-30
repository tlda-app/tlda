// Codex rollout activity source — map OpenAI Codex CLI session transcripts to
// the same internal event shape the Claude-JSONL path produces, so a Codex
// fleet agent yields the same activity cards (and search backfill) as a Claude
// agent with zero changes downstream.
//
// Claude agents write ~/.claude/projects/<hash>/<session>.jsonl; the daemon
// tails them and runs parseSessionLine() → extractActivityEvents(). Codex agents
// write ~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl. Same idea — a
// JSONL we tail — but a different record schema. parseCodexLine() is the Codex
// analog of parseSessionLine(): one rollout line in, one normalized event out
// (or null to skip), in the exact { type, timestamp, blocks, usage } shape that
// extractActivityEvents() already consumes.
//
// Codex rollout record types (verified against real rollouts, Codex v0.140.0,
// plus the current PascalCase stream shape it now emits):
//   { type:'session_meta', payload:{ id, cwd, ... } }          — session header (skip)
//   { type:'turn_context', ... }                               — (skip)
//   { type:'event_msg', payload:{ type:'user_message'|'agent_message'|
//        'token_count'|'task_started'|'task_complete', ... } }
//   { type:'response_item', payload:{ type:'message'|'function_call'|
//        'function_call_output', ... } }
//   { type:'event_msg', payload:{ type:'item_completed',
//        item:{ type:'McpToolCall', server, tool, arguments, status,
//               result:{ content:[{ type:'text', text }] }, duration, id } } }
//        — the authoritative MCP call record the current CLI emits; the older
//        snake_case 'mcp_tool_call_end' form is still handled below.
//
// Tool-call shape: Codex emits fleet MCP tools as
//   { type:'function_call', name:'register', namespace:'mcp__tlda', arguments:'{...}', call_id }
// (note: bare `name` + separate `namespace` — NOT Claude's flat 'mcp__tlda__register').
// Native tools come WITHOUT a namespace, e.g. exec_command (shell): { name:'exec_command',
// arguments:'{"cmd":"ls","workdir":...}' }. normalizeToolName/aliasNativeArgs bridge both
// to what extractActivityEvents expects (a flat 'mcp__tlda__x' name; an `input.command`
// for shell), so the noise filter and arg extraction work unchanged.

import { normalizePrettyResult } from '../shared/activity-pretty-result.mjs'
import { extractFunctionsExecCalls, isMcpToolName, mcpEndEvent } from './functions-exec-activity.mjs'
import { editOperation, textChange } from './edit-operation.mjs'
import { activityResult } from '../shared/activity-result.mjs'
import { isToolSchemaLookup } from '../shared/activity-tool-classification.mjs'

// Native Codex tool name → Claude vocabulary, so a Codex agent's activity
// stream reads identically to a Claude agent's (Skip's call, 2026-06-15:
// "use the Claude vocabulary, it's so much easier to understand").
// VERIFIED against real rollouts: exec_command, update_plan. The rest are
// Codex's documented native tools, mapped best-effort; any name NOT in this
// map falls through to its literal Codex name (so an unmapped/renamed tool
// shows honestly rather than as a wrong guess).
const NATIVE_NAME_MAP = {
  // verified (observed in rollouts):
  exec: 'Bash',
  exec_command: 'Bash',        // Codex's shell — also how it edits files (cat/sed), so Bash covers edits too
  write_stdin: 'BashOutput',   // follow-up input/polling for a still-running shell command
  wait: 'CodeOutput',          // follow-up wait/stop for a yielded functions.exec cell
  update_plan: 'TodoWrite',    // Codex's step-plan tool ≈ Claude's todo/plan tool
  // documented Codex native tools (map when first observed to confirm exact name):
  shell: 'Bash',
  local_shell: 'Bash',
  apply_patch: 'Edit',
  read_file: 'Read',
  web_search: 'WebSearch',
  view_image: 'Read',
}

const KNOWN_NATIVE_TOOL_NAMES = new Set([
  ...Object.keys(NATIVE_NAME_MAP),
  ...Object.values(NATIVE_NAME_MAP),
  'exec',
  'Code',
  'apply_patch',
  'tool_search',
])

const TOOL_OUTPUT_TYPES = new Set([
  'function_call_output',
  'custom_tool_call_output',
  'tool_search_output',
])

// Map (name, namespace) → the flat tool name extractActivityEvents keys on.
// Fleet MCP tools carry namespace 'mcp__tlda'; flattening to 'mcp__tlda__<name>'
// makes them match the daemon's ACTIVITY_NOISE set and produce humanName
// 'tlda/<name>'. Native tools (no namespace) are relabelled to Claude vocab
// via NATIVE_NAME_MAP, falling through to the literal name when unmapped.
export function normalizeToolName(name, namespace) {
  if (!name) return name
  if (namespace) return `${namespace}__${name}`
  return NATIVE_NAME_MAP[name] || name
}

function parseJsonObject(value) {
  if (!value) return {}
  if (typeof value === 'object' && !Array.isArray(value)) return value
  if (typeof value !== 'string') return {}
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { _raw: value }
  } catch {
    return { _raw: value }
  }
}

function compactValue(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim().slice(0, 180)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.length}]`
  if (typeof value === 'object') return JSON.stringify(value).slice(0, 180)
  return ''
}

function addGenericArgSummary(input) {
  if (!input || typeof input !== 'object') return {}
  if (
    input._raw || input.file_path || input.path || input.command || input.pattern ||
    input.message || input.query || input.description || input.reason ||
    input.agent || input.doc || input.ref || input.text || input.action || input.session
  ) return input

  const parts = []
  for (const [key, value] of Object.entries(input)) {
    if (key === 'internal_chat_message_metadata_passthrough') continue
    const rendered = compactValue(value)
    if (!rendered) continue
    parts.push(`${key}=${rendered}`)
    if (parts.join(' ').length > 180) break
  }
  return parts.length ? { ...input, _raw: parts.join(' ').slice(0, 180) } : input
}

function normalizedToolUseEvent({ name, namespace, input, callId, ts }) {
  const normalizedName = normalizeToolName(name, namespace)
  const aliased = addGenericArgSummary(aliasNativeArgs(name, parseJsonObject(input)))
  let normalizedInput = aliased
  if (!namespace && name && !KNOWN_NATIVE_TOOL_NAMES.has(name)) {
    normalizedInput = { ...aliased, _unknownCodexToolKind: name }
  }
  return {
    type: 'assistant',
    timestamp: ts,
    blocks: [{
      type: 'tool_use',
      name: normalizedName || 'codex_tool',
      input: normalizedInput,
      id: callId,
      codex: true,
    }],
  }
}

// Codex native tools name their primary argument differently from Claude's
// built-ins. Alias them onto the keys extractActivityEvents reads
// (file_path / path / command / pattern / …) so the activity card shows a
// useful arg. Only verified tools are mapped; unknown tools pass through and
// still produce a (bare-name) card.
export function aliasNativeArgs(name, input) {
  if (!input || typeof input !== 'object') return input
  switch (name) {
    case 'exec':
    case 'exec_command':
    case 'shell':
    case 'local_shell':
      // Codex shell: { cmd, workdir, ... } → Claude-style `command`
      if (input.cmd != null && input.command == null) {
        return {
          command: Array.isArray(input.cmd) ? input.cmd.join(' ') : input.cmd,
          ...(input.workdir ? { workdir: input.workdir } : {}),
        }
      }
      if (input._raw != null && input.command == null) return { command: input._raw }
      if (input.command == null) {
        const keys = Object.keys(input).filter(k => k !== 'internal_chat_message_metadata_passthrough')
        if (keys.length === 1 && input[keys[0]] === false) return { ...input, command: keys[0] }
      }
      return input
    case 'write_stdin':
      return {
        session: input.session_id ?? input.sessionId ?? 'unknown',
        action: shellFollowupAction(input.chars),
      }
    case 'wait':
      return {
        cell: input.cell_id ?? input.cellId ?? 'unknown',
        action: input.terminate ? 'stop' : 'wait for output',
      }
    case 'tool_search':
      if (input.query != null) return input
      return input
    default:
      return input
  }
}

function shellFollowupAction(chars) {
  if (chars == null || chars === '') return 'wait for output'
  if (chars === '\u0003') return 'send Ctrl-C'
  if (chars === '\u0004') return 'send Ctrl-D'
  const oneLine = String(chars).replace(/\r/g, '\\r').replace(/\n/g, '\\n')
  return `send ${JSON.stringify(oneLine)}`
}

// Codex sometimes stores tool output as a transcript wrapper instead of the
// actual payload:
//   Wall time: ...
//   Output:
//   [{"type":"text","text":"..."}]
// Normalize that at parse time so downstream chat/search/render paths see the
// useful result, not the transport envelope. If anything is ambiguous, return
// the original text.
export function unwrapCodexToolOutput(text) {
  return normalizePrettyResult(text)
}

// Parse a Codex `apply_patch` body into the files it touches + their hunks.
// The patch format (verified):
//   *** Begin Patch
//   *** Update File: /abs/path      (or "Add File" / "Delete File" / "Move to: …")
//   @@
//   -old line
//   +new line
//   *** End Patch
// Returns [{ path, op, diff }] — diff is the raw hunk text for that file (the
// +/- lines), so an Edit card can show the change the same way Claude's does.
export function parseApplyPatchFiles(patch) {
  if (typeof patch !== 'string') return []
  const files = []
  let cur = null
  const fileRe = /^\*\*\* (Update|Add|Delete) File: (.+)$/
  const moveRe = /^\*\*\* Move to: (.+)$/
  for (const line of patch.split('\n')) {
    const m = fileRe.exec(line)
    if (m) {
      if (cur) files.push(cur)
      cur = { path: m[2].trim(), op: m[1].toLowerCase(), diff: '' }
      continue
    }
    const mv = moveRe.exec(line)
    if (mv && cur) { cur.movedTo = mv[1].trim(); continue }
    if (line.startsWith('*** End Patch') || line.startsWith('*** Begin Patch')) continue
    if (cur && (line.startsWith('+') || line.startsWith('-') || line.startsWith('@@') || line.startsWith(' '))) {
      cur.diff += (cur.diff ? '\n' : '') + line
    }
  }
  if (cur) files.push(cur)
  return files
}

// One patch is one act, including when it touches several files. Attribution
// retains every path; the completion supplies every file's actual diff.
function applyPatchEvent(patchBody, callId, ts) {
  const files = parseApplyPatchFiles(patchBody)
  if (!files.length) {
    // unparseable patch — still surface as a single Edit so it's not lost
    return { type: 'assistant', timestamp: ts, blocks: [{ type: 'tool_use', name: 'Edit', input: { _raw: patchBody }, id: callId, codex: true }] }
  }
  const changes = files.map(f => {
    const removed = f.diff.split('\n').filter(line => line.startsWith('-') && !line.startsWith('---')).map(line => line.slice(1)).join('\n')
    const added = f.diff.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1)).join('\n')
    return textChange(f.path, removed, added)
  })
  const operation = editOperation('edit', callId || 'patch', files.flatMap(f => [f.path, f.movedTo]), changes)
  const f = files[0]
  return { type: 'assistant', timestamp: ts, blocks: [{
    type: 'tool_use',
    name: 'Edit',
    input: { file_path: f.path, op: f.op, diff: f.diff, patch: patchBody, edit_operation: operation, ...(f.movedTo ? { movedTo: f.movedTo } : {}) },
    id: callId || 'patch',
    codex: true,
  }] }
}

function outputText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(part => typeof part?.text === 'string' ? part.text : '').join('')
  return value && typeof value === 'object' ? outputText(value.content) : ''
}

function commandText(command) {
  if (!Array.isArray(command)) return typeof command === 'string' ? command : ''
  // CommandExecution records the shell argv, while exec_command took its body.
  const shellFlag = command.findIndex(arg => /^-[a-z]*c$/.test(arg))
  return shellFlag >= 0 ? (command[shellFlag + 1] || '') : command.join(' ')
}

function filePath(value) {
  if (!String(value || '').startsWith('file://')) return value || ''
  return decodeURIComponent(new URL(value).pathname)
}

function readResult(item) {
  const commands = item.parsed_cmd || []
  const read = commands.find(cmd => cmd.type === 'read' && cmd.path)
  if (!read) return null
  const result = { file: read.path }
  // A mixed shell script has one output stream; do not claim a range for one
  // file using other commands' output, or read today's file to invent a total.
  if (commands.length !== 1 || read.cmd !== commandText(item.command)) return result
  const text = item.aggregated_output || ''
  if (/truncated output|output truncated|\d+ (?:tokens|lines) truncated/i.test(text)) return result
  const count = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0
  const sed = /^sed\s+-n\s+['"]?(\d+)(?:,(\d+|\$))?p['"]?\s/.exec(read.cmd)
  if (sed && count) {
    result.start = Number(sed[1])
    result.end = result.start + count - 1
  } else if (/^cat\s+(?:--\s+)?(?:"[^"]+"|'[^']+'|[^\s<>|;&]+)\s*$/.test(read.cmd)) {
    if (count) { result.start = 1; result.end = count }
    result.total = count
  }
  return result
}

function completedToolEvent(item, timestamp, { name, input, result, match }) {
  const failed = item.status === 'failed' || item.status === 'error' || Boolean(result?.error)
  return { type: 'assistant', timestamp, blocks: [{
    type: 'tool_use', name, input, id: item.id,
    status: failed ? 'error' : 'completed', duration: item.duration || null,
    correlationId: item.id, result, codex: true, codexCompletion: match,
  }] }
}

function commandCompletedEvent(item, timestamp) {
  if (!['completed', 'failed', 'error'].includes(item.status)) return null
  const command = commandText(item.command)
  const workdir = filePath(item.cwd)
  const failed = item.status === 'failed' || item.status === 'error' || (Number.isInteger(item.exit_code) && item.exit_code !== 0)
  const first = String(item.aggregated_output || '').split('\n').map(s => s.trim()).find(Boolean)
  const outcome = `${Number.isInteger(item.exit_code) ? `exit ${item.exit_code}` : item.status}${first ? `: ${first}` : ''}`
  return completedToolEvent(item, timestamp, {
    name: 'Bash', input: { command, ...(workdir ? { workdir } : {}) },
    result: activityResult(failed ? { error: outcome } : { line: outcome, read: readResult(item) }),
    match: { kind: 'command', command, workdir },
  })
}

function fileChangeCompletedEvent(item, timestamp) {
  const edits = Object.entries(item.changes || {}).map(([file, change]) => ({ file, diff: change.unified_diff || '' }))
  const failed = item.status === 'failed' || item.status === 'error'
  const first = edits[0]
  return completedToolEvent(item, timestamp, {
    name: 'Edit', input: first ? { file_path: first.file, diff: first.diff } : {},
    result: activityResult(failed ? { error: item.stderr || item.stdout || 'patch failed' }
      : { edits, line: item.stdout }),
    match: { kind: 'patch', files: edits.map(e => e.file) },
  })
}

// The completed item and the script call have different IDs. Only match real
// command text / patch paths within the caller's session, never by arrival
// position: parallel calls routinely finish in the reverse order.
export function matchesCodexCompletion(block, pending) {
  if (!pending.codex || !block.codexCompletion) return false
  const match = block.codexCompletion
  if (match.kind === 'command') {
    return pending.tool === 'Bash' && pending.input.command === match.command
      && (!pending.input.workdir || !match.workdir || pending.input.workdir === match.workdir)
  }
  if (match.kind === 'patch' && pending.tool === 'Edit') {
    const files = pending.input.edit_operation?.files?.map(f => f.path) || [pending.input.file_path]
    return match.files.length > 0 && match.files.every(file => files.some(f => f && (file === f || (!f.startsWith('/') && file.endsWith(`/${f}`)))))
  }
  return false
}

// Project a current-schema McpToolCall item into the same assistant-event
// shape as the legacy mcp_tool_call_end payload: one tool_use carrying the
// flat 'mcp__<server>__<tool>' name plus the real args/status/duration, and one
// tool_result carrying the unwrapped text. Downstream (noise filter, arg
// summary, ingest gate) sees the identical shape either way.
export function mcpItemCompletedEvent(item, timestamp) {
  const server = item?.server
  const tool = item?.tool
  if (!server || !tool) return null
  const result = item.result || {}
  const text = outputText(result) || outputText(item.error) || item.error?.message || ''
  const failed = item.status === 'failed' || item.status === 'error' || result.isError === true
  const id = item.id
  return {
    type: 'assistant',
    timestamp,
    blocks: [
      {
        type: 'tool_use',
        name: `mcp__${server}__${tool}`,
        input: item.arguments || {},
        id,
        status: item.status || (failed ? 'error' : 'completed'),
        duration: item.duration || null,
        correlationId: id,
        result: activityResult(failed ? { error: text || 'MCP call failed' } : { line: text }),
      },
      { type: 'tool_result', id, text, is_error: failed },
    ],
  }
}

// Parse one Codex rollout line into the daemon's internal event shape, or null
// to skip. Mirrors parseSessionLine() in fleet-daemon.mjs:
//   assistant tool call → { type:'assistant', blocks:[{type:'tool_use', name, input, id}] }
//   tool output         → { type:'user', blocks:[{type:'tool_result', id, text, is_error}] }
//   assistant text      → { type:'assistant', blocks:[{type:'text', text}] }
//   user input          → { type:'user', blocks:[{type:'text', text}] }  (activity-skipped, search-kept)
//   token usage         → { type:'assistant', usage:{input, output} }
// Codex performs file edits via a distinct `apply_patch` tool that arrives as a
// `custom_tool_call` (NOT function_call) carrying the patch body — we map it to
// one Edit block per patch so edits render like Claude's (with the diff), instead
// of vanishing or masquerading as Bash.
export function parseCodexLine(jsonStr) {
  let o
  try { o = JSON.parse(jsonStr) } catch { return null }
  return parseCodexRecord(o)
}

const TOOL_CALL_TYPES = new Set(['custom_tool_call', 'function_call', 'tool_search_call'])
const isToolCallId = value => typeof value === 'string' && value.length > 0 && value.length <= 256

// Status-relevant facts in one Codex rollout record, for the daemon's state
// machine. PURE and envelope-agnostic: it reports what the record SAYS
// (turn opened/closed, tool started/finished), never what status that means —
// the machine owns transitions, including the three rules this stream needs:
// a new task_started implicitly closes the prior turn, process death closes an
// open turn, and thread_turns.sqlite is not a source (its inProgress rows go
// stale). Verified against real rollouts, Codex 0.156.1.
//
// Returns null when the record carries no status signal. Deliberate nulls:
// turn_context (turn identity, not an edge — task_started is the open edge),
// item_completed (turn_id + item echo; the response_item pairs already bracket
// tools, so counting both would double-report), and known token/session/world
// metadata. New work clears completion; unknown shapes hold.
export function extractCodexStatusFacts(record) {
  let o = record
  if (typeof o === 'string') {
    try { o = JSON.parse(o) } catch { return null }
  }
  if (!o || typeof o !== 'object') return null
  const ts = typeof o.timestamp === 'string' ? o.timestamp : null
  const p = o.payload && typeof o.payload === 'object' ? o.payload : null
  // Compaction rewrites history inside the open turn; the turn's own
  // task_complete still closes it, and open tools stay tracked.
  if (o.type === 'compacted') return null
  if (!p) return ['session_meta', 'turn_context', 'world_state', 'token_usage_record', 'inter_agent_communication_metadata'].includes(o.type)
    ? null : { ts, turn: 'unknown' }

  if (o.type === 'event_msg') {
    if (p.type === 'task_started' && typeof p.turn_id === 'string') {
      return { ts, turnId: p.turn_id, turn: 'open', tool: null, callId: null, toolName: null }
    }
    if (p.type === 'task_complete' && typeof p.turn_id === 'string') {
      return { ts, turnId: p.turn_id, turn: 'close', tool: null, callId: null, toolName: null }
    }
    if (p.type === 'user_message') return { ts, work: true, pendingInput: true }
    if (['turn_aborted', 'task_aborted', 'error'].includes(p.type)) return { ts, turn: 'unknown' }
    if (['token_count', 'agent_message', 'item_completed', 'thread_settings_applied'].includes(p.type)) return null
    return { ts, turn: 'unknown' }
  }

  if (o.type === 'response_item') {
    // An exec cell wraps inner native calls (see parseCodexRecord); for status
    // the outer cell opening is sufficient — something started — so unlike the
    // activity path this does not unwrap inner calls.
    if (TOOL_CALL_TYPES.has(p.type)) {
      if (!isToolCallId(p.call_id)) return { ts, turn: 'unknown' }
      return {
        ts,
        turnId: typeof p.turn_id === 'string' ? p.turn_id : null,
        turn: null,
        tool: 'open',
        callId: p.call_id ?? null,
        toolName: typeof p.name === 'string' ? p.name : p.type,
      }
    }
    if (TOOL_OUTPUT_TYPES.has(p.type)) {
      if (!isToolCallId(p.call_id)) return { ts, turn: 'unknown' }
      return { ts, turnId: null, turn: null, tool: 'close', callId: p.call_id ?? null, toolName: null }
    }
    // A native child's message to this agent (Codex multi-agent), arriving in
    // the open turn. Work, like any other message; it was `unknown`, and one
    // unknown envelope cleared the turn's completion and held the display at
    // unknown until the next turn opened (nsw-manager-astra, 2026-11-11).
    if (p.type === 'message' || p.type === 'reasoning' || p.type === 'agent_message') return { ts, work: true }
    // The developer-role declaration of the tools available to this turn.
    if (p.type === 'additional_tools') return null
    return { ts, turn: 'unknown' }
  }

  // `inter_agent_communication_metadata` precedes a native child's message and
  // carries only whether it triggers a turn; the message itself is the signal.
  if (['session_meta', 'turn_context', 'world_state', 'token_usage_record', 'inter_agent_communication_metadata'].includes(o.type)) return null
  return { ts, turn: 'unknown' }
}

// Map status facts to a daemon evidence envelope (daemon/agent-evidence.mjs
// is the contract authority; the 'transcript' literal is pinned against
// EVIDENCE_SOURCE.TRANSCRIPT by the test, since agent-runtime cannot import
// daemon/). PURE: facts + agent in, envelope out, or null to stay silent.
//
// Mapping, verified against live 0.156.1 behavior:
//   turn open  -> thinking. A task_started is the harness DECLARING a turn,
//     not a ping awaiting classification: reasoning phases show no pane
//     spinner at all, so 'active' would leave the verdict idle mid-turn.
//   turn close -> idle. Harness-declared turn end; the machine's 2-confirm
//     hysteresis resolves it on the next pane idle scan, ~one scan period.
//   tool open  -> active + tool name. Arms promptly and attaches the acting
//     tool to the reading without moving the verdict.
//   tool close -> active + the closed call id, for pending-tool protection.
//
// atMs is the RECORD's timestamp, deliberately: live records admit, while
// catchup/backfill replays of old records go stale (>EVIDENCE_STALE_MS) and
// drop at admission instead of moving the machine. Missing/unparseable ts
// omits rather than laundering with now().
export function harnessFactsToEnvelope(facts, agentId) {
  if (!facts || typeof facts !== 'object') return null
  if (!agentId || typeof agentId !== 'string') return null
  const atMs = typeof facts.ts === 'string' ? Date.parse(facts.ts) : NaN
  if (!Number.isFinite(atMs)) return null
  if (facts.turn === 'open' && typeof facts.turnId === 'string') {
    return { agentId, source: 'transcript', atMs, activity: 'thinking', turnId: facts.turnId,
      pendingInput: facts.pendingInput === true }
  }
  if (facts.turn === 'close' && typeof facts.turnId === 'string') {
    return { agentId, source: 'transcript', atMs, activity: 'idle', turnId: facts.turnId, completed: true,
      ...(typeof facts.outcome === 'string' ? { outcome: facts.outcome } : {}) }
  }
  if (facts.tool === 'open' && typeof facts.toolName === 'string') {
    return { agentId, source: 'transcript', atMs, activity: 'active', tool: facts.toolName,
      ...(typeof facts.callId === 'string' ? { openedToolIds: [facts.callId] } : {}) }
  }
  if (facts.tool === 'close' && typeof facts.callId === 'string') {
    return { agentId, source: 'transcript', atMs, activity: 'active', closedToolIds: [facts.callId] }
  }
  if (facts.turn === 'unknown') return { agentId, source: 'transcript', atMs, activity: 'unknown' }
  if (facts.work === true) return { agentId, source: 'transcript', atMs, activity: 'active',
    ...(typeof facts.pendingInput === 'boolean' ? { pendingInput: facts.pendingInput } : {}),
    ...(facts.openedToolIds ? { openedToolIds: facts.openedToolIds } : {}),
    ...(facts.closedToolIds ? { closedToolIds: facts.closedToolIds } : {}) }
  return null
}

export function parseCodexRecord(o) {
  const ts = o.timestamp
  const p = o.payload || {}

  if (o.type === 'response_item') {
    if (p.type === 'function_call') {
      let input = parseJsonObject(p.arguments)
      // apply_patch can also surface as a function_call in some Codex builds —
      // route it through the same Edit mapping as the custom_tool_call form.
      if (p.name === 'apply_patch' && !p.namespace) {
        return applyPatchEvent(input.input || input.patch || input.arguments || input.value || '', p.call_id, ts)
      }
      return normalizedToolUseEvent({ name: p.name, namespace: p.namespace, input, callId: p.call_id, ts })
    }
    if (p.type === 'custom_tool_call') {
      if (p.name === 'exec') {
        const calls = extractFunctionsExecCalls(p.input)
        if (calls.length) {
          // MCP calls have their own authoritative mcp_tool_call_end record,
          // including the real args/result/error. Emit only native inner calls
          // here so the outer JavaScript envelope never becomes a fake Bash.
          const nativeCalls = calls.filter(call => !isMcpToolName(call.name))
          if (!nativeCalls.length) return null
          const blocks = nativeCalls.flatMap((call, index) => {
            const id = nativeCalls.length === 1 ? p.call_id : `${p.call_id}#${index}`
            const patch = call.input?._resolvedString ?? call.input?.value
            if (call.name === 'apply_patch' && typeof patch === 'string') {
              return applyPatchEvent(patch, id, ts).blocks.map(block => ({ ...block, completionExpected: true }))
            }
            // A dynamic argument is not a command or patch. Its actual item
            // will supply the input; do not invent a row from a JS variable.
            if (call.name === 'apply_patch' || (['exec_command', 'shell', 'local_shell'].includes(call.name)
              && call.input?.cmd == null && call.input?.command == null)) return []
            return [{
              type: 'tool_use',
              name: normalizeToolName(call.name),
              input: addGenericArgSummary(aliasNativeArgs(call.name, call.input)),
              id,
              codex: true,
              completionExpected: ['exec_command', 'shell', 'local_shell', 'apply_patch'].includes(call.name),
            }]
          })
          return {
            type: 'assistant',
            timestamp: ts,
            blocks,
          }
        }
        // An exec cell with no recognizable tools is still real activity. Keep
        // it honest without presenting the transport envelope as Bash.
        return normalizedToolUseEvent({
          name: isToolSchemaLookup(p.input) ? 'ToolSearch' : 'Code',
          input: { description: 'run JavaScript', code: typeof p.input === 'string' ? p.input : '' },
          callId: p.call_id,
          ts,
        })
      }
      if (p.name === 'apply_patch') {
        const ev = applyPatchEvent(typeof p.input === 'string' ? p.input : '', p.call_id, ts)
        if (ev) return ev
      }
      return normalizedToolUseEvent({ name: p.name, input: p.input, callId: p.call_id, ts })
    }
    if (p.type === 'tool_search_call') {
      return normalizedToolUseEvent({ name: 'tool_search', input: p.arguments || {}, callId: p.call_id, ts })
    }
    if (TOOL_OUTPUT_TYPES.has(p.type)) {
      // Current Codex stores output as an array of input_text content blocks.
      const rawText = outputText(p.output)
      const text = unwrapCodexToolOutput(rawText)
      const is_error = /Process exited with code [1-9]/.test(rawText) || /\berror\b/i.test(text.slice(0, 60))
      return { type: 'user', timestamp: ts, blocks: [{ type: 'tool_result', id: p.call_id, text, is_error }] }
    }
    if (p.type === 'reasoning') {
      const extractText = v => {
        if (typeof v === 'string') return v
        if (!Array.isArray(v)) return ''
        return v.map(item => (typeof item === 'string' ? item : (item?.text || ''))).filter(Boolean).join('\n')
      }
      const reasoningText = (extractText(p.summary) || extractText(p.content)).trim()
      if (!reasoningText) return null
      return { type: 'assistant', timestamp: ts, blocks: [{ type: 'thinking', thinking: reasoningText }] }
    }
    if (p.type === 'message') {
      if (p.role === 'assistant') {
        const text = (p.content || []).filter(c => c && c.type === 'output_text').map(c => c.text).join('')
        if (!text) return null
        return { type: 'assistant', timestamp: ts, blocks: [{ type: 'text', text }] }
      }
      // developer (permissions/skills) and user (env-context wrapper) messages
      // are scaffolding, not agent activity — skip. Real user input arrives as
      // the event_msg 'user_message' below.
      return null
    }
    if (p.type === 'agent_message') {
      const text = outputText(p.content)
      const final = /^Message Type: FINAL_ANSWER\n[\s\S]*?\nPayload:\n([\s\S]*)$/.exec(text)
      if (!final) return null
      return { type: 'assistant', timestamp: ts, blocks: [{ type: 'text',
        text: `${p.author || 'Subagent'}:\n${final[1]}` }] }
    }
    if (typeof p.name === 'string' || p.call_id) {
      return normalizedToolUseEvent({ name: p.name || p.type, namespace: p.namespace, input: p.arguments || p.input || {}, callId: p.call_id, ts })
    }
    return null
  }

  if (o.type === 'event_msg') {
    if (p.type === 'mcp_tool_call_end') return mcpEndEvent(p, ts)
    if (p.type === 'item_completed') {
      if (p.item?.type === 'McpToolCall') return mcpItemCompletedEvent(p.item, ts)
      if (p.item?.type === 'CommandExecution') return commandCompletedEvent(p.item, ts)
      if (p.item?.type === 'FileChange') return fileChangeCompletedEvent(p.item, ts)
    }
    if (p.type === 'user_message') {
      return { type: 'user', timestamp: ts, blocks: [{ type: 'text', text: p.message || '' }] }
    }
    if (p.type === 'token_count') {
      const u = p.info && p.info.last_token_usage
      if (!u) return null
      return {
        type: 'assistant', timestamp: ts,
        usage: { input: u.input_tokens || 0, output: u.output_tokens || 0,
          ...(p.info.model_context_window > 0 ? { contextWindow: p.info.model_context_window } : {}) },
      }
    }
    // agent_message duplicates the response_item assistant text (same turn) — skip
    // to avoid double-counting. task_started / task_complete carry no activity.
    return null
  }

  // session_meta / turn_context / unknown — skip.
  return null
}
