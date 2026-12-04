// agy activity-card source — emit the same activity events for agy agents
// that the Claude-JSONL path emits for claude agents.
//
// agy agents write their turns to sqlite
// (~/.gemini/antigravity-cli/conversations/<id>.db, `steps` table) instead
// of JSONL, so without this source an agy agent shows awake/thinking
// (pane-based) but produces NO activity cards. Step payloads are protobuf
// blobs read by field number (wire format only, no .proto); see the layout
// note above agyStepEvents. Step types: 14=user, 15=assistant, 132=tool call,
// 101=system notice.
//
// New rows flow to the daemon's existing bufferActivity() so they ride the
// same throttle + `activity-event` WS message — no new card pipeline.

import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { truncatePrettyResult } from '../shared/activity-pretty-result.mjs'
import { activityResult } from '../shared/activity-result.mjs'
import { editOperation, snippetChange, textChange } from './edit-operation.mjs'
import { humanToolName, isPrettyPrintTool, toolBaseName } from '../shared/activity-tool-classification.mjs'
import { isObservableDaemonProcessBinding } from './daemon-process-binding.mjs'
import { SEARCH_INDEX_RECORD_BYTES } from '../shared/search-index-record.mjs'
import {
  AGY_CONVERSATION_ID_RE,
  inspectAgyConversationOwner,
  normalizeExpectedAgentName,
  readAgyLastConversationsPointer,
} from './agy-session-identity.mjs'

export const AGY_STEP_USER = 14
export const AGY_STEP_ASSISTANT = 15
export const AGY_STEP_TOOL = 132
export const AGY_STEP_NOTICE = 101
// The row a turn that died on an API error ends on (measured below).
export const AGY_STEP_ERROR = 17

// agy streams a step into its row rather than inserting it complete. Measured
// on a live turn 2026-10-30 (2,031 reads at 200ms over one real turn, 32 rows,
// 41 observed changes): an assistant row appears at status 8 carrying a few
// hundred bytes and no planner prose or tool request, then grows to several
// kilobytes and settles at status 3; a tool row appears at status 1 or 2 and
// settles the same way. NOT ONE row changed again after it reached status 3.
// A row caught short of that can show prose with no tool request, which is the
// exact shape of a finished turn, so a completion requires status 3.
//
// Settling is not the same as succeeding. From agy's own CortexStepStatus
// descriptor and verified across all 622 conversation databases on this
// machine (2026-12-02):
//   Terminal (settled) statuses:
//     3 = DONE, 4 = INVALID (e.g. unknown tool name or bad args — 17/17 rows
//     followed by later rows), 5 = CLEARED (compacted/cleared steps — all
//     46,493 rows followed by later rows), 6 = CANCELED, 7 = ERROR,
//     12 = INTERRUPTED.
//   In-flight (unsettled) statuses:
//     0 = UNSPECIFIED, 1 = PENDING, 2 = RUNNING, 8 = GENERATING, 9 = WAITING,
//     11 = QUEUED.
// Treating any terminal status as still being written parks the reader
// permanently in front of that row (as status 4 did for idio-intro-neon on
// 2026-12-02), hiding all subsequent activity and holding idle detection.
//
// Position is NOT finality: 3 of those 41 live changes were to a row that
// already had a higher idx above it, so "something came after it" does not
// mean a row is done.
export const AGY_STEP_DONE = 3
export const AGY_STEP_INVALID = 4
export const AGY_STEP_CLEARED = 5
// A settled row at 6 was cancelled (the task-notice reader reads it so).
export const AGY_STEP_CANCELLED = 6
export const AGY_STEP_ERROR_STATUS = 7
export const AGY_STEP_INTERRUPTED = 12
const AGY_SETTLED_STATUSES = Object.freeze([
  AGY_STEP_DONE,
  AGY_STEP_INVALID,
  AGY_STEP_CLEARED,
  AGY_STEP_CANCELLED,
  AGY_STEP_ERROR_STATUS,
  AGY_STEP_INTERRUPTED,
])
export function agyStepIsSettled(step) {
  return AGY_SETTLED_STATUSES.includes(step?.status)
}

// Typed read of the step payload (protobuf wire format, no .proto file). The
// layout was measured on three live conversations (2026-10-29; 491 tool steps,
// 289 assistant steps, every one matched):
//   step_type 15 (assistant): field 20 is the planner response. 20.1 is the
//     prose; 20.7 is a tool-call request (call id, tool name, JSON args) that
//     the type-132 step of the same call carries again, so it is not text.
//     Everything else in the payload is ids, timestamps and token counts.
//   step_type 132 (tool call): field 5.4 is the call: 4.1 call id, 4.2 tool
//     name, 4.3 JSON arguments. MCP calls are tool `call_mcp_tool` with the
//     real address in the arguments.
function readVarint(buf, offset) {
  let value = 0n
  let shift = 0n
  let i = offset
  for (;;) {
    if (i >= buf.length) throw new Error('truncated varint')
    const byte = buf[i++]
    value |= BigInt(byte & 0x7f) << shift
    if (!(byte & 0x80)) break
    shift += 7n
    if (shift > 63n) throw new Error('oversized varint')
  }
  return [value, i]
}

// Top-level fields of one message: { field, bytes } for length-delimited
// fields and { field, value } for varints (fixed-width fields are skipped). A payload that stops parsing cleanly
// yields the fields read so far.
export function protoFields(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || [])
  const out = []
  let o = 0
  try {
    while (o < buf.length) {
      const [tag, o1] = readVarint(buf, o)
      o = o1
      const field = Number(tag >> 3n)
      const wire = Number(tag & 7n)
      if (field === 0) break
      if (wire === 0) {
        const [value, o2] = readVarint(buf, o)
        out.push({ field, value })
        o = o2
      } else if (wire === 1) {
        o += 8
      } else if (wire === 5) {
        o += 4
      } else if (wire === 2) {
        const [len, o2] = readVarint(buf, o)
        const n = Number(len)
        if (!Number.isSafeInteger(n) || o2 + n > buf.length) break
        out.push({ field, bytes: buf.subarray(o2, o2 + n) })
        o = o2 + n
      } else {
        break
      }
    }
  } catch { /* keep what was read */ }
  return out
}

function nested(buf, ...path) {
  let cur = buf
  for (const field of path) {
    const hit = protoFields(cur).find((f) => f.field === field && f.bytes)
    if (!hit) return null
    cur = hit.bytes
  }
  return cur
}

function textField(buf, field) {
  const hit = buf && protoFields(buf).find((f) => f.field === field && f.bytes)
  return hit ? hit.bytes.toString('utf8') : null
}

function varintField(buf, field) {
  const hit = buf && protoFields(buf).find((f) => f.field === field && f.value !== undefined)
  return hit ? Number(hit.value) : null
}

// agy's native tools, mapped onto the names and argument shapes the rest of
// the app already renders -- the same translation codex-activity.mjs performs
// for Codex (`exec` to Bash, `read_file` to Read, `apply_patch` to Edit, and
// `{cmd, workdir}` to `{command, workdir}`). Without it an agy card is the raw
// Gemini tool name over a blob of Gemini's own argument JSON, while every
// other harness produces the cards the app was built to show.
//
// The map covers the vocabulary measured across all 50 conversation databases
// on this machine on 2026-10-30, by call count: run_command 373, read_file
// 296, manage_task 150, view_file 126, search_web 118, grep_search 30,
// write_to_file 15, write_file 12, edit_file 11, find_by_name 5 and
// replace_file_content 4. An unmapped tool keeps its own name and arguments
// rather than being guessed at.
//
// MCP calls are not here: they already arrive as `<server>__<tool>` and become
// `tlda/inbox` and friends, which the pretty-print set recognizes as they are.
const AGY_NATIVE_NAME_MAP = Object.freeze({
  run_command: 'Bash',
  read_file: 'Read',
  view_file: 'Read',
  write_file: 'Write',
  write_to_file: 'Write',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  search_web: 'WebSearch',
})

// Deliberately NOT mapped, because the name would promise a card the data
// cannot fill:
//   manage_task  -- agy's task status operations, not a todo list; a TodoWrite
//                   card is built from `todos`, which agy never sends.
//   schedule     -- ScheduleWakeup is a pretty-print tool whose card carries a
//                   result over the wire, and agy supplies none, so the card
//                   would render empty.
//   list_dir     -- a Glob card renders a recursive find, while list_dir is an
//                   immediate listing of one directory. The card would show a
//                   command the agent did not run.
// Renaming without a matching shape is worse than leaving the tool under its
// own name.

// Absent means absent. An empty string is a real value -- a deletion edit's
// replacement, an empty file's contents -- and dropping it loses the operation
// (pic-route-reviewer, 9993866).
const firstOf = (args, ...keys) => { for (const key of keys) if (args[key] != null) return args[key]; return undefined }
const withDefined = entries => Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined))

// agy's arguments in our shape. `toolSummary` and `toolAction` are agy's own
// human labels for the call and are kept, because the card's one-line text is
// built from them.
export function agyNativeToolInput(name, args) {
  if (!args || typeof args !== 'object') return args
  const keep = withDefined({ toolSummary: args.toolSummary, toolAction: args.toolAction })
  switch (name) {
    case 'run_command':
      return { ...keep, ...withDefined({ command: firstOf(args, 'CommandLine', 'command'), workdir: firstOf(args, 'Cwd') }) }
    case 'read_file':
    case 'view_file': {
      // EndLine is the last line to read; `limit` is how many lines. Passing
      // one as the other reads the wrong range and renders a command the agent
      // never ran -- 56 reads in the corpus start past line one.
      const start = firstOf(args, 'StartLine')
      const end = firstOf(args, 'EndLine')
      const limit = end == null ? undefined : Math.max(1, end - (start ?? 1) + 1)
      return { ...keep, ...withDefined({ file_path: firstOf(args, 'AbsolutePath', 'Path'), offset: start, limit }) }
    }
    case 'write_file':
    case 'write_to_file':
      // Append is the only thing separating adding to a file from replacing
      // it, and a Write card cannot say it. Such a call keeps its own name
      // and shape; `null` means "do not map this one".
      if (args.Append === true) return null
      return { ...keep, ...withDefined({ file_path: firstOf(args, 'TargetFile', 'Path'), content: firstOf(args, 'CodeContent', 'Content') }) }
    case 'edit_file':
    case 'replace_file_content':
      return { ...keep, ...withDefined({ file_path: firstOf(args, 'TargetFile', 'Path'), old_string: firstOf(args, 'TargetContent', 'Target'), new_string: firstOf(args, 'ReplacementContent', 'Replacement') }) }
    case 'grep_search': {
      // The renderer interpolates `glob` as one string, so several filters
      // cannot be carried: joined they become one --include selecting none of
      // them, and dropped they leave a Grep card claiming an unfiltered search
      // over files the agent never looked at. One filter maps; several keep
      // the call's own name and arguments.
      const includes = firstOf(args, 'Includes')
      const list = Array.isArray(includes) ? includes : includes == null ? [] : [includes]
      if (list.length > 1) return null
      return { ...keep, ...withDefined({ pattern: firstOf(args, 'Query'), path: firstOf(args, 'SearchPath') }),
        ...(list.length === 1 ? { glob: String(list[0]) } : {}) }
    }
    case 'find_by_name':
      return { ...keep, ...withDefined({ pattern: firstOf(args, 'Pattern'), path: firstOf(args, 'SearchDirectory') }) }
    case 'search_web':
      return { ...keep, ...withDefined({ query: firstOf(args, 'query', 'Query'), domain: firstOf(args, 'domain') }) }
    default:
      return args
  }
}

function cleanAgyResultText(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim()
      if (!t) return false
      if (/^The tool's output was truncated due to being too long\b/.test(t)) return false
      if (/^Here is a preview with the middle of the output truncated:?$/.test(t)) return false
      if (/^(?:Created|Completed) At:\s+\S+/.test(t)) return false
      if (/^(?:File Path|Total Lines|Total Bytes):\s+/.test(t)) return false
      if (/^Task id "[^"]+" (?:finished|was cancell?ed|failed) with result:?$/i.test(t)) return false
      return true
    })
    .join('\n')
}

function stripAgyResultPreamble(raw) {
  if (typeof raw !== 'string') return ''
  const lines = raw.split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const t = lines[i].trim()
    if (
      !t ||
      /^(?:Created|Completed) At:\s+\S+/.test(t) ||
      /^The tool's output was truncated due to being too long\b/.test(t) ||
      /^Here is a preview with the middle of the output truncated:?$/.test(t)
    ) {
      i++
      continue
    }
    break
  }
  return lines.slice(i).join('\n').trim()
}

function parseAgyReadRange(rawName, input, rawResultText) {
  if (rawName !== 'read_file' && rawName !== 'view_file') return null
  const file = input?.file_path
  if (!file || typeof rawResultText !== 'string') return null
  const m = rawResultText.match(/^Showing lines (\d+)\s*(?:-|–|to)\s*(\d+)(?:\s+of\s+(\d+))?\b/im)
  if (!m) return null
  const totalMatch = m[3] == null ? rawResultText.match(/^Total Lines:\s*(\d+)\b/im) : null
  const total = m[3] != null ? Number(m[3]) : (totalMatch ? Number(totalMatch[1]) : undefined)
  return {
    file,
    start: Number(m[1]),
    end: Number(m[2]),
    ...(total != null ? { total } : {}),
  }
}

function agyTaskNotificationEvent(step, payload, ts, isNoise) {
  const notice = nested(payload, 114)
  if (!notice || textField(notice, 3) !== 'task_notification') return null
  if (isNoise && (isNoise('run_command') || isNoise('bash'))) return null
  const notice2 = nested(notice, 2)
  const notice4 = nested(notice, 4)
  const title = (textField(notice2, 1) || '').trim()
  if (/:\s*Timer has expired$/i.test(title)) return null
  const cmdMeta = nested(notice2, 10, 3)
  const summary = title.replace(/\s+(?:finished|was cancell?ed|failed)$/i, '').trim()
    || textField(cmdMeta, 1)
    || textField(notice4, 3)
    || ''
  if (!summary) return null
  const rawResultText = textField(notice4, 4) || ''
  let exitCode = varintField(cmdMeta, 3)
  if (exitCode == null) {
    const codeMatch = rawResultText.match(/(?:Command|The command) exited with code (-?\d+)/i)
    if (codeMatch) exitCode = Number(codeMatch[1])
  }
  const rowStatus = step.status ?? varintField(payload, 4)
  const cancelled = rowStatus === AGY_STEP_CANCELLED || rowStatus === AGY_STEP_INTERRUPTED || varintField(notice2, 4) === 1 || /\bwas cancell?ed$/i.test(title)
  const errored = !cancelled && (rowStatus === AGY_STEP_ERROR_STATUS || rowStatus === AGY_STEP_INVALID || /\bfailed$/i.test(title) || (exitCode != null && exitCode !== 0))
  const status = errored ? 'error' : cancelled ? 'cancelled' : 'completed'
  const arg = exitCode != null ? `Finished: ${summary} (exit ${exitCode})` : `Finished: ${summary}`
  const id = textField(notice4, 3) || `agy-step-${step.idx ?? '?'}`
  const cleaned = cleanAgyResultText(rawResultText) || (exitCode != null ? `exit ${exitCode}` : '')
  const result = activityResult(errored ? { error: cleaned } : { line: cleaned })
  const evt = { tool: 'Bash', arg, ts, id, correlationId: id, status }
  if (result) evt.result = result
  return evt
}

// Map one agy step row to activity events matching extractActivityEvents:
//   assistant text → { tool: '_text', arg: text, ts }
//   tool call      → { tool, arg, ts, id, input }
// User-role text is skipped — the claude path likewise skips user text —
// and a step whose typed fields are absent emits nothing: fail safe, never a
// garbage card.
// `conversationId` scopes a completed Edit/Write's edit_operation id: `call_N`
// repeats across conversations, and the edit-operation store keeps only the
// first row for an id. Without it no edit_operation is attached.
export function agyStepEvents(step, isNoise, now = () => new Date().toISOString(), conversationId = null) {
  const events = []
  const payload = step?.step_payload
  if (!payload || payload.length === 0) return events
  const ts = agyStepTimestamp(payload) || now()
  if (step.step_type === AGY_STEP_ASSISTANT) {
    const m = nested(payload, 20)
    const text = (textField(m, 1) || '').trim()
    const reasoning = (textField(m, 3) || '').trim()
    if (reasoning && reasoning !== text) {
      events.push({ tool: '_reasoning', arg: reasoning, ts })
    }
    if (text) events.push({ tool: '_text', arg: text, ts })
    return events
  }
  if (step.step_type === AGY_STEP_NOTICE) {
    const noticeEvt = agyTaskNotificationEvent(step, payload, ts, isNoise)
    if (noticeEvt) events.push(noticeEvt)
    return events
  }
  if (step.step_type !== AGY_STEP_TOOL) return events
  const call = nested(payload, 5, 4)
  const callId = textField(call, 1)
  const id = callId && /^call_\d+$/.test(callId) ? callId : `agy-step-${step.idx ?? '?'}`
  let args = null
  try {
    const parsed = JSON.parse(textField(call, 3) || '')
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed
  } catch { /* no JSON arguments */ }
  let rawName = textField(call, 2)
  if (rawName === 'call_mcp_tool' && args?.ServerName && args?.ToolName) {
    rawName = `${args.ServerName}__${args.ToolName}`
    // The call's own arguments, not agy's wrapper around them: a report's
    // summary, a delegation's brief and a thread's task id live under
    // `Arguments`, and the card reads them from the input.
    let inner = args.Arguments
    if (typeof inner === 'string') {
      try { inner = JSON.parse(inner) } catch { inner = null }
    }
    const summary = args.toolSummary
    args = inner && typeof inner === 'object' && !Array.isArray(inner) ? { ...inner } : {}
    // agy's own one-line description of the call rides on the wrapper.
    if (summary && args.toolSummary === undefined) args.toolSummary = summary
  }
  if (!rawName) return events
  const base = toolBaseName(rawName)
  if (isNoise && isNoise(base)) return events
  // A mapping that cannot carry the call's meaning returns null, and then the
  // tool keeps its own name as well as its own arguments: a card that misstates
  // what ran is worse than a plain one.
  const normalized = AGY_NATIVE_NAME_MAP[rawName] ? agyNativeToolInput(rawName, args) : null
  const mapped = normalized === null ? null : AGY_NATIVE_NAME_MAP[rawName]
  const tool = mapped || humanToolName(rawName)
  const input = mapped ? normalized : args
  const bg = rawName === 'run_command' ? nested(payload, 148) : null
  const bgSummary = bg
    ? (textField(bg, 7) || input?.toolSummary || input?.toolAction || textField(bg, 4) || input?.command || '')
    : ''
  const arg = bg
    ? (bgSummary ? `Backgrounded: ${bgSummary}` : 'Backgrounded')
    : input
      ? (input.toolSummary || input.toolAction || input.command || input.file_path || input.pattern || input.query || input.path || input.text || '')
      : ''
  if (bg && input && typeof input === 'object') {
    input.toolSummary = String(arg)
  }
  const rowStatus = step.status ?? varintField(payload, 4)
  const result2 = nested(payload, 140, 2)
  const meta3 = nested(result2, 3)
  const outcome = textField(meta3, 5)
  const error31 = textField(nested(payload, 31), 2)
  const rawResultText = textField(result2, 1) || ''
  const cleanedResultText = cleanAgyResultText(rawResultText)
  const exitCode = varintField(nested(meta3, 10, 3), 3)
  const status = (rowStatus === AGY_STEP_ERROR_STATUS || rowStatus === AGY_STEP_INVALID || outcome === 'Errored' || Boolean(error31) || (exitCode != null && exitCode !== 0))
    ? 'error'
    : (rowStatus === AGY_STEP_CANCELLED || rowStatus === AGY_STEP_INTERRUPTED || outcome === 'Canceled' || outcome === 'Cancelled')
      ? 'cancelled'
      : 'completed'
  const result = activityResult({
    error: status === 'error' ? (error31 || cleanedResultText || (exitCode != null ? `exit ${exitCode}` : null)) : null,
    line: status === 'error' ? null : (cleanedResultText || (exitCode != null ? `exit ${exitCode}` : null)),
    read: parseAgyReadRange(rawName, input, rawResultText),
  })
  // The record every other harness attaches, so a settle of this edit names
  // this agent (bin/fleet-daemon.mjs bufferActivity -> recordEdit).
  if (conversationId && status === 'completed' && (tool === 'Edit' || tool === 'Write') && mapped && input?.file_path) {
    const file = input.file_path
    const change = tool === 'Write' ? textChange(file, '', input.content ?? '') : snippetChange(file, input.old_string ?? '', input.new_string ?? '')
    input.edit_operation = editOperation(tool, `agy:${conversationId}#${step.idx ?? '?'}:${callId || id}`, [file], [change])
  }
  const evt = { tool, arg: String(arg), ts, id, correlationId: id, status }
  if (input && Object.keys(input).length > 0) evt.input = input
  if (result) evt.result = result
  if (status !== 'error' && isPrettyPrintTool(rawName, input)) {
    const prettyBody = stripAgyResultPreamble(rawResultText)
    if (prettyBody) evt.prettyResult = truncatePrettyResult(prettyBody, rawName)
  }
  events.push(evt)
  return events
}

// The step's creation time: 5.1 is { 1: seconds, 2: nanos }.
function agyStepTimestamp(payload) {
  const fields = protoFields(nested(payload, 5, 1))
  const seconds = fields.find((f) => f.field === 1 && f.value !== undefined)
  if (!seconds) return null
  const nanos = fields.find((f) => f.field === 2 && f.value !== undefined)
  return new Date(Number(seconds.value) * 1000 + Math.floor(Number(nanos?.value ?? 0n) / 1e6)).toISOString()
}

// The structured notice (114.4) contains message id, recipient, sender, and
// original body. The successful send_message call and its rendered notice
// are other copies of this same exchange.
export function agyNativeSubagentStep(row, { child = false } = {}) {
  if (row.status !== AGY_STEP_DONE || !row.step_payload) return null
  if (row.step_type !== AGY_STEP_TOOL && row.step_type !== AGY_STEP_NOTICE && !(child && agyStepCompletesTurn(row))) return null
  const payload = row.step_payload
  const timestamp = agyStepTimestamp(payload)
  if (!timestamp) return null
  // A settled final response closes the child turn. Its prose is private;
  // AGY records what was sent to the parent separately as an addressed notice.
  if (row.step_type === AGY_STEP_ASSISTANT) return { kind: 'return', record_id: String(row.idx), timestamp }
  if (row.step_type === AGY_STEP_NOTICE) {
    const notice = nested(payload, 114)
    if (textField(notice, 3) !== 'agent_message') return null
    const delivery = nested(notice, 4)
    return { kind: 'message', record_id: textField(delivery, 1), recipient: textField(delivery, 2),
      sender: textField(delivery, 3), text: textField(delivery, 4), timestamp }
  }
  if (row.step_type !== AGY_STEP_TOOL) return null
  const call = nested(payload, 5, 4)
  if (textField(call, 2) !== 'invoke_subagent') return null
  const result = textField(nested(payload, 140, 2), 1) || ''
  const id = /Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([\da-f-]{36})"/i.exec(result)?.[1]
  if (!id) return null
  let input
  try { input = JSON.parse(textField(call, 3)) } catch { return null }
  if (typeof input?.Prompt !== 'string' || !input.Prompt.trim()) return null
  return { kind: 'spawn', child: id, subject: input.Role || input.TypeName,
    text: input.Prompt, record_id: String(row.idx), timestamp }
}

// One session-search entry for a user or assistant step, in the shape the
// existing `jsonl-index` message carries (the same one every other harness
// sends): { agent_id, session_id, role, timestamp, text }. User text is 19.2,
// assistant prose is 20.1; tool calls and system steps are not indexed.
export function agyStepSearchEntry(step, { agentId, sessionId }) {
  const payload = step?.step_payload
  if (!payload || payload.length === 0) return null
  let role
  let text
  if (step.step_type === AGY_STEP_USER) {
    role = 'user'
    text = textField(nested(payload, 19), 2)
  } else if (step.step_type === AGY_STEP_ASSISTANT) {
    role = 'assistant'
    text = textField(nested(payload, 20), 1)
  } else {
    return null
  }
  text = (text || '').trim()
  const timestamp = agyStepTimestamp(payload)
  if (text.length < 3 || !timestamp) return null
  return { agent_id: agentId, session_id: sessionId, role, timestamp, text }
}

// Does this step end its turn? An assistant step's field 20 carries the
// planner response: 20.1 is prose and 20.7 is a tool-call request. A step that
// wrote prose and asked for no tool is the turn's last model output: the very
// next row is always a turn opener, or the end of the conversation.
//
// A turn opens at a user step (14) OR a system notice (101). The notice is a
// real opener, not punctuation: measured over the settled corpus, work resumes
// 0 seconds after one, while the notice itself arrives 4 to 184 seconds after
// the completion it follows. Treating it as terminal is what made an earlier
// version of this rule wrong -- six settled cases ran 11 to 88 further model
// and tool rows after a notice, found by pic-route-reviewer, 9990469.
//
// Measured read-only over every conversation database on this machine on
// 2026-10-30: 50 databases spanning 2026-09-15 to 2026-10-29. 140 steps match
// the rule and every one is followed by an opener or by nothing at all; none
// is followed by further model output. 80 of the 216 assistant steps that
// carry prose ALSO carry a tool request, and those are mid-turn steps this
// rule excludes, so "the model wrote something" is not the test. The `status`
// column is not the test either: 3 is set on user, assistant, system and
// finished tool rows alike, including on all six of those notices.
export function agyStepCompletesTurn(step) {
  if (step?.step_type !== AGY_STEP_ASSISTANT || step.status !== AGY_STEP_DONE) return false
  const response = nested(step.step_payload, 20)
  if (!response) return false
  const prose = (textField(response, 1) || '').trim()
  if (!prose) return false
  return !protoFields(response).some((f) => f.field === 7 && f.bytes)
}

// Does this step end its turn for IDLE purposes — success, harness/API
// error, or cancellation? Returns the outcome, or null while the turn may
// still be running. Only the idle paths ask: an errored or cancelled
// ending counts as completed there and nowhere as success.
//
// Measured over all 590 conversation databases on this machine
// (2026-11-29): 28 conversations end on a settled step_type 17 row, every
// sampled one carrying an API error (RESOURCE_EXHAUSTED 429). Mid-turn the
// same row often precedes a retry (of 1,059 such rows, most are followed by
// more work), so it counts only as the store's last word — the question
// both callers ask of it (the live tick admits it in step order, where a
// following step reopens the turn; the present-tense read only ever sees
// the newest row). An assistant row settled cancelled (status 6) is
// stricter: all 18 such rows are followed only by a new turn's opener or
// by nothing. An errored ASSISTANT row (status 7) was seen 4 times, each
// followed by the type-17 row that is the real last word, so it is not an
// ending of its own.
export function agyStepEndsTurnForIdle(step) {
  if (agyStepCompletesTurn(step)) return 'completed'
  if (!agyStepIsSettled(step)) return null
  if (step?.step_type === AGY_STEP_ERROR) return 'error'
  if (step?.step_type === AGY_STEP_ASSISTANT && step.status === AGY_STEP_CANCELLED) return 'cancelled'
  return null
}

// One step → one daemon evidence envelope, or null to stay silent. Same
// contract and same 'transcript' source the Claude ingestor and
// codex-activity's harnessFactsToEnvelope already use, so every existing
// correlation gate in daemon/agent-status.mjs keeps applying unchanged: a
// completion is dropped unless its turn was opened by a thinking envelope
// carrying the same binding and turn id.
//
// atMs is the STEP's own timestamp, deliberately, exactly as the Claude and
// Codex paths use the record's: a live step admits, while a replay of old
// steps goes stale and drops at admission instead of moving the machine. A
// step with no readable timestamp stays silent rather than laundering now().
//
// Tool steps emit activity without `openedToolIds`. agy writes no tool-result
// row -- the module header records that result bodies are unmapped -- so a
// call id declared open here could never be closed, and the pending-tool
// guard would hold every later completion forever.
export function agyStepEnvelope(step, { agentId, transcriptBinding, turnId }) {
  if (!agentId || !transcriptBinding) return null
  const payload = step?.step_payload
  if (!payload || payload.length === 0) return null
  const ts = agyStepTimestamp(payload)
  const atMs = ts ? Date.parse(ts) : NaN
  if (!Number.isFinite(atMs) || !Number.isSafeInteger(step.idx)) return null
  const bound = { agentId, source: 'transcript', atMs, transcriptBinding, recordKey: step.idx }
  if (step.step_type === AGY_STEP_USER || step.step_type === AGY_STEP_NOTICE) {
    return typeof turnId === 'string' ? { ...bound, activity: 'thinking', turnId, pendingInput: false } : null
  }
  if (step.step_type === AGY_STEP_TOOL) {
    const name = textField(nested(payload, 5, 4), 2)
    return name ? { ...bound, activity: 'active', tool: humanToolName(name) } : { ...bound, activity: 'active' }
  }
  if (typeof turnId !== 'string') return null
  const outcome = agyStepEndsTurnForIdle(step)
  if (outcome) return { ...bound, activity: 'idle', turnId, completed: true,
    ...(outcome !== 'completed' ? { outcome } : {}) }
  if (step.step_type !== AGY_STEP_ASSISTANT) return null
  return { ...bound, activity: 'thinking', turnId, pendingInput: false }
}

// The evidence binding for one agy conversation. Distinct from the Claude
// ingestor's `watchId\0sessionId`, and compared only against itself.
export function agyTranscriptBinding(conversationId) {
  return `agy\0${conversationId}`
}

function memoizePathAllowed(transcriptPathAllowed = () => true) {
  if (transcriptPathAllowed?._memoized) return transcriptPathAllowed
  const cache = new Map()
  const fn = (filePath) => {
    if (cache.has(filePath)) return cache.get(filePath)
    const allowed = Boolean(transcriptPathAllowed(filePath))
    cache.set(filePath, allowed)
    return allowed
  }
  fn._memoized = true
  return fn
}

// cwd → conversation id via the pointer agy itself maintains, gated on
// kickoff/login ownership whenever a target agent (or shared-cwd verification
// requirement) is present. Never attributes `last_conversations.json[cwd]` to
// an agent when the conversation's kickoff/login names a different seat.
export function agyConversationIdForCwd(
  cwd,
  home = os.homedir(),
  transcriptPathAllowed = () => true,
  options = {},
) {
  if (!cwd) return null
  const allowPath = memoizePathAllowed(transcriptPathAllowed)
  const convId = readAgyLastConversationsPointer(cwd, {
    home,
    transcriptPathAllowed: allowPath,
  })
  if (!convId) return null
  if (options.claimedByOthers?.has?.(convId)) return null

  const targetAgent = options.agent || (options.agentName ? { name: options.agentName } : null)
  if (targetAgent || options.requireVerifiedOwner) {
    const owner = inspectAgyConversationOwner(convId, {
      home,
      agent: targetAgent,
      transcriptPathAllowed: allowPath,
    })
    if (owner.status === 'mismatch') return null
    if ((options.requireVerifiedOwner || normalizeExpectedAgentName(targetAgent)) && owner.status !== 'verified') {
      return null
    }
  }
  return convId
}

// The agent's own conversation:
//   1. Bound `agent.session_id` (validated against kickoff/login owner so a
//      misbound session_id belonging to another seat is refused instead of
//      cross-attributing activity or completion).
//   2. PID-owned open `presence/<uuid>.lock` / `conversations/<uuid>.db`
//      when supplied by the caller.
//   3. `last_conversations.json[cwd]` fallback, only when unclaimed by other
//      agents/PIDs and verified for the target agent.
export function agyConversationIdForAgent(
  agent,
  home = os.homedir(),
  transcriptPathAllowed = () => true,
  options = {},
) {
  const allowPath = memoizePathAllowed(transcriptPathAllowed)
  const rawPidConvId = options.pidOwnedConversationId
    || options.pidConversationsByAgentId?.get?.(agent?.id)
    || (agent?.tmux_session ? options.pidConversationsByTmuxSession?.get?.(agent.tmux_session) : null)
    || null
  const pidConvId = rawPidConvId && AGY_CONVERSATION_ID_RE.test(String(rawPidConvId))
    ? String(rawPidConvId)
    : null

  if (agent?.session_id != null && agent.session_id !== '') {
    const sid = String(agent.session_id)
    if (!AGY_CONVERSATION_ID_RE.test(sid)) return null
    const sidClaimedByOther = Boolean(options.claimedByOthers?.has?.(sid))
    const owner = sidClaimedByOther
      ? { status: 'mismatch' }
      : inspectAgyConversationOwner(sid, {
          home,
          agent,
          transcriptPathAllowed: allowPath,
        })
    if (sidClaimedByOther || owner.status === 'mismatch') {
      if (pidConvId && pidConvId !== sid && !options.claimedByOthers?.has?.(pidConvId)) {
        const pidOwner = inspectAgyConversationOwner(pidConvId, {
          home,
          agent,
          transcriptPathAllowed: allowPath,
        })
        if (pidOwner.status !== 'mismatch') return pidConvId
      }
      return null
    }
    return sid
  }

  if (pidConvId) {
    if (options.claimedByOthers?.has?.(pidConvId)) return null
    const owner = inspectAgyConversationOwner(pidConvId, {
      home,
      agent,
      transcriptPathAllowed: allowPath,
    })
    if (owner.status === 'mismatch') return null
    return pidConvId
  }

  return agyConversationIdForCwd(agent?.cwd, home, allowPath, {
    ...options,
    agent,
  })
}

function agyConversationsDir(home = os.homedir()) {
  return path.join(home, '.gemini', 'antigravity-cli', 'conversations')
}

// One activity tick: for each agy agent, read steps newer than what we've
// seen, emit their activity events, and submit their user/assistant text to
// the session index. On first sight of an agent its activity starts from
// "now" (the goose rule: no old cards), but its existing text is indexed once
// so past sessions are searchable; the index ignores re-sent entries, so a
// daemon restart re-submits harmlessly. `lastSeen` is a Map(agentId → idx)
// the caller owns across ticks.
//   deps: { bufferActivity, indexEntries, submitStatus, log, lastSeen, isNoise, home }
// `indexEntries(entries)` returns false when the entries were not delivered;
// the agent's cursor then stays put and the same steps are retried next tick,
// with nothing emitted in between.
//
// `submitStatus(envelope)` hands turn edges to the daemon's evidence
// admission, so an agy agent produces the same transcript-source completion
// evidence that automatic hibernation already requires of Claude and Codex.
// First sight emits none of it, for the same reason it emits no old cards:
// yesterday's turns must not move today's verdict.
const INDEX_CHUNK = 200
const agyFileSigByLastSeen = new WeakMap()
const agyBindingByLastSeen = new WeakMap()
const agyPendingByLastSeen = new WeakMap()

function activityBinding(agent, convId) {
  return JSON.stringify([agent.id, agent.tmux_session, agent.session_id, agent.cwd, convId])
}

function agyDbFileSignature(dbPath) {
  const st = fs.statSync(dbPath, { throwIfNoEntry: false })
  if (!st) return null
  const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })
  const walMtime = wst ? wst.mtimeMs : 0
  const walSize = wst ? wst.size : 0
  return `${st.ino}:${st.mtimeMs}:${st.size}:${walMtime}:${walSize}`
}

export async function agyActivityTick(agents, deps) {
  const {
    bufferActivity,
    indexEntries,
    submitStatus,
    recordCommand = null,
    log = console,
    lastSeen,
    isNoise,
    home = os.homedir(),
    transcriptPathAllowed = () => true,
    pidConversationsByAgentId = null,
    pidConversationsByTmuxSession = null,
    isCurrent = () => true,
    isAgentCurrent = null,
    nativeChildren,
    observeChild,
    sendNativeEvent,
    yieldControl = yieldToLoop,
    signal,
  } = deps
  let activeAgent = null
  const checkCurrent = () => {
    signal?.throwIfAborted()
    const ok = activeAgent && typeof isAgentCurrent === 'function'
      ? isAgentCurrent(activeAgent)
      : isCurrent()
    if (ok) return
    const error = new Error('Agy bindings changed during activity read')
    error.code = 'AGY_BINDING_CHANGED'
    throw error
  }
  // A row count alone does not bound SQLite/blob decoding time. Yield on
  // elapsed work as well, including the ownership passes and index packing.
  let sliceStarted = performance.now(), sliceRows = 0, sliceBytes = 0
  const checkpoint = (bytes = 0) => {
    signal?.throwIfAborted()
    sliceRows++
    sliceBytes += bytes
    if (sliceRows < INDEX_CHUNK && sliceBytes < SEARCH_INDEX_RECORD_BYTES
      && performance.now() - sliceStarted < 5) return null
    return yieldControl().then(() => {
      checkCurrent()
      sliceStarted = performance.now(); sliceRows = 0; sliceBytes = 0
    })
  }
  await yieldControl()
  checkCurrent()
  sliceStarted = performance.now()
  const allowPath = memoizePathAllowed(transcriptPathAllowed)
  let sigMap = lastSeen && typeof lastSeen === 'object' ? agyFileSigByLastSeen.get(lastSeen) : null
  if (!sigMap && lastSeen && typeof lastSeen === 'object') {
    sigMap = new Map()
    agyFileSigByLastSeen.set(lastSeen, sigMap)
  }
  let bindings = agyBindingByLastSeen.get(lastSeen)
  if (!bindings) {
    bindings = new Map()
    agyBindingByLastSeen.set(lastSeen, bindings)
  }
  let pendingMap = lastSeen && typeof lastSeen === 'object' ? agyPendingByLastSeen.get(lastSeen) : null
  if (!pendingMap && lastSeen && typeof lastSeen === 'object') {
    pendingMap = new Map()
    agyPendingByLastSeen.set(lastSeen, pendingMap)
  }
  // In records of at most INDEX_CHUNK entries and SEARCH_INDEX_RECORD_BYTES of
  // JSON; an entry larger than that goes alone.
  const indexRows = async (rows, agent, convId, visit = () => {}) => {
    let chunk = []
    let bytes = 0
    const submit = () => {
      checkCurrent()
      return !indexEntries || indexEntries(chunk) !== false
    }
    for (const row of rows) {
      const pending = visit(row)
      if (pending) await pending
      const entry = indexEntries && agyStepSearchEntry(row, { agentId: agent.id, sessionId: convId })
      if (entry) {
        const size = Buffer.byteLength(JSON.stringify(entry)) + 1
        if (chunk.length && (chunk.length >= INDEX_CHUNK || bytes + size > SEARCH_INDEX_RECORD_BYTES)) {
          if (!submit()) return false
          chunk = []
          bytes = 0
        }
        chunk.push(entry)
        bytes += size
      }
      const pause = checkpoint(row.step_payload?.length || 0)
      if (pause) await pause
    }
    return chunk.length ? submit() : true
  }

  const observableAgyAgents = (agents || []).filter(
    agent => agent && agent?.metadata?.kind === 'agy' && isObservableDaemonProcessBinding(agent),
  )
  const cwdKeyCache = new Map()
  const normalizeCwdKey = (cwd) => {
    if (!cwd) return ''
    const raw = String(cwd)
    if (cwdKeyCache.has(raw)) return cwdKeyCache.get(raw)
    const resolved = fs.existsSync(raw) ? fs.realpathSync(raw) : raw
    cwdKeyCache.set(raw, resolved)
    return resolved
  }
  const cwdCounts = new Map()
  const claimOwnersByConv = new Map()
  const addClaimOwner = (convId, agentId) => {
    if (!convId || !agentId) return
    let owners = claimOwnersByConv.get(convId)
    if (!owners) {
      owners = new Set()
      claimOwnersByConv.set(convId, owners)
    }
    owners.add(agentId)
  }
  for (const agent of observableAgyAgents) {
    const pause = checkpoint()
    if (pause) await pause
    const key = normalizeCwdKey(agent.cwd)
    if (key) cwdCounts.set(key, (cwdCounts.get(key) || 0) + 1)
    const pidConv = pidConversationsByAgentId?.get?.(agent.id)
      || (agent.tmux_session ? pidConversationsByTmuxSession?.get?.(agent.tmux_session) : null)
      || null
    if (pidConv && AGY_CONVERSATION_ID_RE.test(String(pidConv))) {
      addClaimOwner(String(pidConv), agent.id)
    }
    if (agent.session_id && AGY_CONVERSATION_ID_RE.test(String(agent.session_id))) {
      const sid = String(agent.session_id)
      const owner = inspectAgyConversationOwner(sid, {
        home,
        agent,
        transcriptPathAllowed: allowPath,
      })
      if (owner.status !== 'mismatch') addClaimOwner(sid, agent.id)
    }
  }

  const resolvedByAgentId = new Map()
  for (const agent of observableAgyAgents) {
    const pause = checkpoint()
    if (pause) await pause
    const claimedByOthers = {
      has(convId) {
        const owners = claimOwnersByConv.get(convId)
        if (!owners || owners.size === 0) return false
        return owners.size > 1 || !owners.has(agent.id)
      },
    }
    const cwdKey = normalizeCwdKey(agent.cwd)
    const requireVerifiedOwner = Boolean(cwdKey && (cwdCounts.get(cwdKey) || 0) > 1)
    const convId = agyConversationIdForAgent(agent, home, allowPath, {
      claimedByOthers,
      pidConversationsByAgentId,
      pidConversationsByTmuxSession,
      requireVerifiedOwner,
    })
    if (convId) addClaimOwner(convId, agent.id)
    resolvedByAgentId.set(agent.id, convId)
  }

  const targets = observableAgyAgents.map(agent => ({ agent, root: agent, convId: resolvedByAgentId.get(agent.id) }))
  const seen = new Set()
  for (const target of targets) {
    const { agent, root, convId, parent } = target
    activeAgent = root
    if (typeof isAgentCurrent === 'function' && !isAgentCurrent(root)) continue
    const pause = checkpoint()
    if (pause) await pause
    if (!convId || seen.has(convId)) continue
    seen.add(convId)
    const binding = activityBinding(agent, convId)
    const children = nativeChildren?.get(binding) || new Map()
    const enqueueChild = child => {
      targets.push({ agent: { id: child.id, cwd: agent.cwd }, root, convId: child.convId, parent: target })
    }
    for (const child of children.values()) enqueueChild(child)
    if (bindings.has(agent.id) && bindings.get(agent.id) !== binding) {
      lastSeen.delete(agent.id)
      sigMap.delete(agent.id)
      pendingMap?.delete(agent.id)
    }
    bindings.set(agent.id, binding)
    const dbPath = path.join(agyConversationsDir(home), `${convId}.db`)
    if (!allowPath(dbPath)) continue
    const fileSig = agyDbFileSignature(dbPath)
    if (!fileSig) continue
    if (lastSeen.has(agent.id) && sigMap?.get(agent.id) === fileSig) continue
    let db = null
    try {
      db = new Database(dbPath, { readonly: true })
      const visitNative = async (row, historical) => {
        const fact = agyNativeSubagentStep(row, { child: Boolean(parent) })
        if (!fact) return
        let childId, parentId = agent.id, direction = 'to_child'
        if (fact.kind === 'spawn') {
          if (fact.child === convId || claimOwnersByConv.has(fact.child)) return
          let child = children.get(fact.child)
          if (!child) {
            const childPath = path.join(agyConversationsDir(home), `${fact.child}.db`)
            if (!allowPath(childPath)) return
            const id = await observeChild(agent.id, fact.child, fact.subject, childPath, historical, fact.timestamp)
            checkCurrent()
            if (!id) return
            child = { id, convId: fact.child }
            children.set(fact.child, child)
            nativeChildren.set(binding, children)
            if (!historical && !lastSeen.has(id)) lastSeen.set(id, -1)
            enqueueChild(child)
          }
          childId = child.id
        } else if (fact.kind === 'message' && fact.recipient === convId && fact.record_id && fact.text) {
          if (parent && fact.sender === parent.convId) {
            if (row.idx === 0) return // invoke_subagent delivered its brief here
            parentId = parent.agent.id
            childId = agent.id
          } else {
            childId = children.get(fact.sender)?.id
            direction = 'to_parent'
          }
        } else if (fact.kind === 'return') {
          parentId = parent.agent.id
          childId = agent.id
          direction = 'to_parent'
        }
        if (childId && !sendNativeEvent({ parent_agent_id: parentId, child_agent_id: childId,
          harness: 'agy', source_session_id: convId, record_id: fact.record_id, kind: fact.kind,
          direction, text: fact.text, timestamp: fact.timestamp, subject: fact.subject })) {
          throw new Error(`native ${fact.kind} ${convId}#${row.idx} from ${fact.timestamp} was refused by the daemon outbox`)
        }
      }
      if (!lastSeen.has(agent.id)) {
        // First sight indexes prose but emits no historical activity. Keep all
        // row positions without loading ordinary tool results into JS. Recover
        // native exchanges in this same cooperative snapshot.
        const nativeRows = observeChild ? ` OR
          (step_type = ${AGY_STEP_TOOL} AND instr(step_payload, CAST('invoke_subagent' AS BLOB)) > 0) OR
          (step_type = ${AGY_STEP_NOTICE} AND instr(step_payload, CAST('agent_message' AS BLOB)) > 0)` : ''
        const all = db.prepare(`
          SELECT idx, step_type, status,
            CASE WHEN step_type IN (?, ?)${nativeRows} THEN step_payload END AS step_payload
          FROM steps ORDER BY idx ASC
        `).iterate(AGY_STEP_USER, AGY_STEP_ASSISTANT)
        let lastIdx = -1, settledAll = true, blockedByNonTool = false
        const pending = new Set()
        if (!await indexRows(all, agent, convId, row => {
          if (!agyStepIsSettled(row)) {
            settledAll = false
            if (row.step_type === AGY_STEP_TOOL) pending.add(row.idx)
            else blockedByNonTool = true
            return
          }
          if (!blockedByNonTool || !observeChild) lastIdx = row.idx
          if (observeChild && !blockedByNonTool && row.step_payload &&
              (row.step_type === AGY_STEP_TOOL || row.step_type === AGY_STEP_NOTICE || (parent && row.step_type === AGY_STEP_ASSISTANT))) {
            return visitNative(row, true)
          }
        })) continue
        checkCurrent()
        lastSeen.set(agent.id, lastIdx)
        const trackedPending = [...pending].filter(idx => idx <= lastIdx)
        if (trackedPending.length) pendingMap?.set(agent.id, new Set(trackedPending))
        else pendingMap?.delete(agent.id)
        if (settledAll && fileSig) sigMap?.set(agent.id, fileSig)
        continue
      }
      const since = lastSeen.get(agent.id)
      const prevPending = pendingMap?.get(agent.id)
      const pendingList = prevPending ? [...prevPending].filter(idx => Number.isSafeInteger(idx) && idx <= since) : []
      const rows = []
      const nextPending = new Set(pendingList)
      let inFlight = false
      const selectSql = pendingList.length
        ? `SELECT idx, step_type, status, step_payload FROM steps WHERE idx > ? OR idx IN (${pendingList.map(() => '?').join(',')}) ORDER BY idx ASC`
        : 'SELECT idx, step_type, status, step_payload FROM steps WHERE idx > ? ORDER BY idx ASC'
      for (const row of db.prepare(selectSql).iterate(since, ...pendingList)) {
        if (!agyStepIsSettled(row)) {
          inFlight = true
          // A background command/task tool row stays in-flight (status 2) while
          // later turns run and settle. Track it in `pendingMap` and keep
          // reading so it never blocks subsequent activity cards or thinking
          // edges; an in-flight assistant/user/notice row still stops the scan
          // so partial prose is never passed or misread as complete.
          if (row.step_type === AGY_STEP_TOOL) {
            nextPending.add(row.idx)
            continue
          }
          break
        }
        nextPending.delete(row.idx)
        rows.push(row)
        const pause = checkpoint(row.step_payload?.length || 0)
        if (pause) await pause
      }
      if (!rows.length) {
        checkCurrent()
        if (!inFlight && fileSig) sigMap?.set(agent.id, fileSig)
        continue
      }
      // Stop at the first row agy is still writing. Consuming it would move the
      // cursor past content that has not arrived, so the turn it belongs to
      // would never be seen whole. It is read again on the next tick. A row
      // that settled as cancelled or failed is not still being written and the
      // reader passes straight over it.
      if (!await indexRows(rows, agent, convId)) continue
      const events = []
      for (const r of rows) {
        if (observeChild) await visitNative(r, false)
        events.push(...agyStepEvents(r, isNoise, undefined, convId))
        const pause = checkpoint(r.step_payload?.length || 0)
        if (pause) await pause
      }
      const envelopes = []
      if (submitStatus && !parent) {
        // A turn is named by the step that opened it -- a user step or a
        // system notice -- which may sit in an earlier batch, so recover it
        // from the store rather than carrying more cursor state across ticks.
        const opener = db.prepare(
          'SELECT MAX(idx) AS idx FROM steps WHERE step_type IN (?, ?) AND idx <= ?'
        ).get(AGY_STEP_USER, AGY_STEP_NOTICE, rows[0].idx)
        let turnId = opener?.idx == null ? null : `${convId}#${opener.idx}`
        const transcriptBinding = agyTranscriptBinding(convId)
        for (const r of rows) {
          if (r.step_type === AGY_STEP_USER || r.step_type === AGY_STEP_NOTICE) turnId = `${convId}#${r.idx}`
          const envelope = agyStepEnvelope(r, { agentId: agent.id, transcriptBinding, turnId })
          if (envelope) envelopes.push(envelope)
          const pause = checkpoint(r.step_payload?.length || 0)
          if (pause) await pause
        }
      }
      checkCurrent()
      if (events.length) bufferActivity(agent.id, events)
      // A shell write leaves no Edit/Write record; the ingester credits a
      // settle to a recent command naming the file, as it does for Claude.
      if (recordCommand) for (const evt of events) {
        if (evt.tool === 'Bash' && typeof evt.input?.command === 'string') recordCommand(agent.id, evt.input.command, evt.input.workdir ?? agent.cwd)
      }
      for (const envelope of envelopes) submitStatus(envelope)
      const nextLastSeen = Math.max(since, rows[rows.length - 1].idx)
      lastSeen.set(agent.id, nextLastSeen)
      const trackedPending = [...nextPending].filter(idx => idx <= nextLastSeen)
      if (trackedPending.length) pendingMap?.set(agent.id, new Set(trackedPending))
      else pendingMap?.delete(agent.id)
      if (!inFlight && fileSig) sigMap?.set(agent.id, fileSig)
    } catch (e) {
      if (e.code === 'AGY_BINDING_CHANGED' || signal?.aborted) throw e
      log.warn?.(`agy activity tick failed for ${agent.id}: ${e.message}`)
    } finally {
      try { db?.close() } catch { /* already closed */ }
    }
  }
}

// Is this agy agent's conversation fully consumed right now? The daemon asks
// before it will act on a completion, exactly as it asks the Claude ingestor
// through inspectIdleEvidence, and for the same reason: a completion is only
// trustworthy while the reader is demonstrably caught up with the store it
// came from. An unreadable or unbound conversation, or a cursor behind the
// newest step, holds instead of guessing.
//
// `binding` is compared only against the binding on the agent's own recorded
// completion, so a conversation that changes under an agent invalidates it.
export function agyIdleEvidence(agent, { lastSeen, home = os.homedir(), transcriptPathAllowed = () => true, ...options } = {}) {
  const hold = reason => ({ held: true, reason })
  let completedTurnNow = false
  let completedAtMs = null
  if (!agent || agent.metadata?.kind !== 'agy') return hold('agy-binding-unavailable')
  if (!isObservableDaemonProcessBinding(agent)) return hold('agy-binding-unavailable')
  const allowPath = memoizePathAllowed(transcriptPathAllowed)
  const convId = agyConversationIdForAgent(agent, home, allowPath, options)
  if (!convId) return hold('agy-conversation-unresolved')
  const previousBinding = agyBindingByLastSeen.get(lastSeen)?.get(agent.id)
  if (previousBinding && previousBinding !== activityBinding(agent, convId)) return hold('agy-conversation-binding-changed')
  const dbPath = path.join(agyConversationsDir(home), `${convId}.db`)
  if (!allowPath(dbPath)) return hold('agy-conversation-unreadable')
  const cursor = lastSeen?.get(agent.id)
  if (!Number.isSafeInteger(cursor)) return hold('agy-conversation-unread')
  let db = null
  try {
    db = new Database(dbPath, { readonly: true })
    const newest = db.prepare('SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx DESC LIMIT 1').get()
    if (newest?.idx == null) return hold('agy-conversation-empty')
    if (!agyStepIsSettled(newest)) return hold('agy-conversation-step-in-flight')
    if (newest.idx !== cursor) return hold('agy-conversation-not-caught-up')
    // Present tense, not a replay: whether the conversation AS IT STANDS ends
    // on a completed turn. A restart loses the recorded completion for an
    // agent that finished before it, and nothing replays one, because
    // replaying yesterday's turn as today's verdict is exactly what the
    // first-sight rule exists to stop. This answers a different question --
    // what is true of the store now -- and the caller still requires a pane
    // that does not contradict it.
    completedTurnNow = agyStepEndsTurnForIdle(newest) != null
    // When that turn ended, from the step itself: a restart cannot move it.
    const endedAtMs = completedTurnNow ? Date.parse(agyStepTimestamp(newest.step_payload)) : NaN
    if (Number.isFinite(endedAtMs)) completedAtMs = endedAtMs
  } catch {
    return hold('agy-conversation-unreadable')
  } finally {
    try { db?.close() } catch { /* already closed */ }
  }
  return { held: false, binding: agyTranscriptBinding(convId), completedTurnNow, completedAtMs }
}
