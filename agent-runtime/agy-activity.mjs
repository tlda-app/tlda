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
// Tool RESULT bodies are not mapped (v1): cards show the tool and its args,
// and result-built pretty cards do not fire for agy.

import fs from 'fs'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import { humanToolName, toolBaseName } from '../shared/activity-tool-classification.mjs'
import { isObservableDaemonProcessBinding } from './daemon-process-binding.mjs'

export const AGY_STEP_USER = 14
export const AGY_STEP_ASSISTANT = 15
export const AGY_STEP_TOOL = 132

// Typed read of the step payload (protobuf wire format, no .proto file). The
// layout was measured on live sessions of three agents (2026-10-29; 177 tool
// steps, 233 assistant steps, every one matched):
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

// Map one agy step row to activity events matching extractActivityEvents:
//   assistant text → { tool: '_text', arg: text, ts }
//   tool call      → { tool, arg, ts, id, input }
// User-role text is skipped — the claude path likewise skips user text —
// and a step whose typed fields are absent emits nothing: fail safe, never a
// garbage card.
export function agyStepEvents(step, isNoise, now = () => new Date().toISOString()) {
  const events = []
  const payload = step?.step_payload
  if (!payload || payload.length === 0) return events
  const ts = now()
  if (step.step_type === AGY_STEP_ASSISTANT) {
    const text = (textField(nested(payload, 20), 1) || '').trim()
    if (text) events.push({ tool: '_text', arg: text, ts })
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
  }
  if (!rawName) return events
  const base = toolBaseName(rawName)
  if (isNoise && isNoise(base)) return events
  const tool = humanToolName(rawName)
  const arg = args
    ? (args.toolSummary || args.toolAction || args.AbsolutePath || args.DirectoryPath || args.command || args.pattern || args.query || args.text || '')
    : ''
  const evt = { tool, arg: String(arg), ts, id }
  if (args && Object.keys(args).length > 0) evt.input = args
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

// cwd → conversation id via the pointer agy itself maintains. Last writer
// wins across concurrent agents sharing one workspace (the same race the
// identity resolver documents); fleet seats normally have distinct
// checkouts. No pointer, no crash: the tick skips the agent.
export function agyConversationIdForCwd(cwd, home = os.homedir(), transcriptPathAllowed = () => true) {
  if (!cwd) return null
  const pointerPath = path.join(home, '.gemini', 'antigravity-cli', 'cache', 'last_conversations.json')
  if (!transcriptPathAllowed(pointerPath)) return null
  let parsed
  try {
    const text = fs.readFileSync(pointerPath, 'utf8')
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  // agy keys this pointer by the cwd as given (measured: '/tmp/...' stored
  // unresolved on macOS), while callers may hand over either form; try raw
  // first, then resolved.
  const direct = parsed[cwd]
  if (typeof direct === 'string' && direct) return direct
  try {
    const resolved = parsed[fs.realpathSync(cwd)]
    return typeof resolved === 'string' && resolved ? resolved : null
  } catch {
    return null
  }
}

// The agent's own conversation. A binding that names its session reads that
// conversation and nothing else: the cwd pointer belongs to whichever agy
// process wrote last in that directory, so it never overrides a known binding.
// Only an agent with no bound session falls back to the pointer.
const AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9_-]+$/
export function agyConversationIdForAgent(agent, home = os.homedir(), transcriptPathAllowed = () => true) {
  if (agent?.session_id != null && agent.session_id !== '') {
    return AGY_CONVERSATION_ID_RE.test(String(agent.session_id)) ? String(agent.session_id) : null
  }
  return agyConversationIdForCwd(agent?.cwd, home, transcriptPathAllowed)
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
//   deps: { bufferActivity, indexEntries, log, lastSeen, isNoise, home }
// `indexEntries(entries)` returns false when the entries were not delivered;
// the agent's cursor then stays put and the same steps are retried next tick,
// with nothing emitted in between.
const INDEX_CHUNK = 200

export function agyActivityTick(agents, deps) {
  const { bufferActivity, indexEntries, log = console, lastSeen, isNoise, home = os.homedir(), transcriptPathAllowed = () => true } = deps
  const submit = (entries) => {
    if (!indexEntries) return true
    for (let i = 0; i < entries.length; i += INDEX_CHUNK) {
      if (indexEntries(entries.slice(i, i + INDEX_CHUNK)) === false) return false
    }
    return true
  }
  for (const agent of agents || []) {
    const kind = agent?.metadata?.kind
    if (!agent || kind !== 'agy' || !isObservableDaemonProcessBinding(agent)) continue
    const convId = agyConversationIdForAgent(agent, home, transcriptPathAllowed)
    if (!convId) continue
    const dbPath = path.join(agyConversationsDir(home), `${convId}.db`)
    if (!transcriptPathAllowed(dbPath)) continue
    const entriesFor = (rows) => rows
      .map((r) => agyStepSearchEntry(r, { agentId: agent.id, sessionId: convId }))
      .filter(Boolean)
    let db = null
    try {
      db = new Database(dbPath, { readonly: true })
      if (!lastSeen.has(agent.id)) {
        const all = db.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx ASC').all()
        if (!submit(entriesFor(all))) continue
        lastSeen.set(agent.id, all.length ? all[all.length - 1].idx : -1)
        continue
      }
      const since = lastSeen.get(agent.id)
      const rows = db.prepare(
        'SELECT idx, step_type, step_payload FROM steps WHERE idx > ? ORDER BY idx ASC'
      ).all(since)
      if (!rows.length) continue
      if (!submit(entriesFor(rows))) continue
      const events = []
      for (const r of rows) events.push(...agyStepEvents(r, isNoise))
      if (events.length) bufferActivity(agent.id, events)
      lastSeen.set(agent.id, rows[rows.length - 1].idx)
    } catch (e) {
      log.warn?.(`agy activity tick failed for ${agent.id}: ${e.message}`)
    } finally {
      try { db?.close() } catch { /* already closed */ }
    }
  }
}
