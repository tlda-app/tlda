// Status facts from the deployed Claude transcript, before activity rendering
// drops its turn outcomes. No message text is used to establish completion.
// Correlation is limited to the current turn and discarded at the next input.
const MAX_TURN_RECORDS = 4096
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256
// Records that carry transcript bookkeeping, not an idle verdict. Claude Code
// 2.1.330 added data-flow-records, data-flow-incomplete and derived-from
// (first written 2026-11-30T22:48Z); unlisted, each read as unknown inside a
// turn, so no turn closed and no Claude agent could be confirmed idle.
const METADATA_TYPES = new Set(['attachment', 'api-request', 'api-request-blob', 'api-request-shape', 'last-prompt',
  'ai-title', 'mode', 'permission-mode', 'atis-latch', 'tools-used', 'cost-state', 'file-history-delta',
  'file-history-snapshot', 'data-flow-records', 'data-flow-incomplete', 'derived-from'])
// The record types that carry turn meaning. Any other type is one a newer
// Claude Code added: it is read as bookkeeping, like those above, and counted
// in state.unrecognized so its reader can report it. Reading it as unknown
// instead stopped every Claude turn from closing when 2.1.330 added three.
const TURN_TYPES = new Set(['assistant', 'user', 'system', 'queue-operation'])

export function createClaudeStatusState() {
  return { sessionId: null, turnId: null, records: new Set(), tools: new Set(), correlated: false,
    ended: false, errored: false, hookOK: true, queue: [], queueUnknown: false, idleCompaction: null, awaited: new Set(),
    unrecognized: new Map() }
}

export function extractClaudeStatusFacts(record, state, sessionId) {
  if (!record || typeof record !== 'object' || record.isSidechain === true) return null
  if (!id(sessionId)) return null
  // File-history backups carry no sessionId, so they are recognized first.
  if (record.type === 'file-history-delta' || record.type === 'file-history-snapshot') return null
  if (record.sessionId !== sessionId) return { ts: record.timestamp, turn: 'unknown' }
  if (state.sessionId !== sessionId) Object.assign(state, createClaudeStatusState(), { sessionId, unrecognized: state.unrecognized })
  const unrecognized = !TURN_TYPES.has(record.type) && !METADATA_TYPES.has(record.type)
  if (unrecognized) state.unrecognized.set(String(record.type), (state.unrecognized.get(String(record.type)) || 0) + 1)
  const base = { ts: record.timestamp, turnId: state.turnId }
  const unknown = () => {
    state.correlated = false
    return { ...base, turn: 'unknown' }
  }
  // Claude Code's input queue lives in its process. A process that exits with
  // input still queued (a seat hibernated while notifications waited) writes
  // no dequeue or remove for it, and the resumed process starts empty:
  // guidance held 97 such enqueues across its 11-17 resume and could never be
  // confirmed idle again. The SessionStart hook's record of a resume or
  // startup marks the new process, so what was queued before it is gone.
  // Claude writes that record late, after queue operations of the new
  // process, so it drops only what was enqueued before its own time; and a
  // dequeue or remove takes the newest entry, which is the new process's.
  // Compaction keeps the process, and its queue.
  if (record.type === 'attachment' && record.attachment?.hookEvent === 'SessionStart'
    && /:(resume|startup)$/.test(String(record.attachment.hookName || ''))) {
    const startedAtMs = Date.parse(record.timestamp)
    state.queue = Number.isFinite(startedAtMs) ? state.queue.filter(atMs => atMs >= startedAtMs) : []
    state.queueUnknown = false
    return { ts: record.timestamp, pendingInput: state.queue.length > 0 }
  }
  if (record.type === 'queue-operation') {
    if (record.operation === 'enqueue') {
      const atMs = Date.parse(record.timestamp)
      state.queue.push(Number.isFinite(atMs) ? atMs : -Infinity)
      if (state.queue.length > MAX_TURN_RECORDS) state.queue.shift()
    } else if (record.operation === 'dequeue' || record.operation === 'remove') {
      if (state.queue.length > 0) state.queue.pop()
      else state.queueUnknown = true
    } else return unknown()
    return { ...base, pendingInput: state.queue.length > 0 || state.queueUnknown, work: true }
  }
  const needsIdentity = record.type === 'assistant' || record.type === 'user'
    || (record.type === 'system' && ['stop_hook_summary', 'turn_duration'].includes(record.subtype))
  if (needsIdentity && !id(record.uuid)) return unknown()
  // Compaction while waiting for input: a boundary between turns, then the
  // summary written as a user record that answers it. Neither is input, so
  // the closed turn stays closed. Inside an open turn both still hold.
  if (!state.turnId && record.type === 'system' && record.subtype === 'compact_boundary' && id(record.uuid)) {
    state.idleCompaction = record.uuid
    return null
  }
  if (!state.turnId && record.type === 'user' && record.isCompactSummary === true
    && state.idleCompaction != null && record.parentUuid === state.idleCompaction) {
    state.idleCompaction = null
    return null
  }
  state.idleCompaction = null
  const content = record.message?.content
  const blocks = Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text' }] : []
  const results = blocks.filter(block => block?.type === 'tool_result')
  if (record.type === 'user' && results.length === 0 && id(record.uuid)) {
    // Queued input is served before a new prompt opens a turn, so an enqueue
    // older than this prompt is not still waiting. Without a SessionStart
    // record to clear them (ode-target-checker, 2026-12-02: five enqueues from
    // its first minutes, none dequeued), stale enqueues held every later turn
    // open as pending input, and the seat never read idle.
    const promptAtMs = Date.parse(record.timestamp)
    if (Number.isFinite(promptAtMs)) state.queue = state.queue.filter(atMs => atMs >= promptAtMs)
    state.turnId = record.uuid
    state.records = new Set([record.uuid])
    state.awaited = new Set()
    state.tools.clear()
    state.correlated = true
    state.ended = false
    state.errored = false
    state.hookOK = true
    if (state.queue.length === 0) state.queueUnknown = false
    return { ts: record.timestamp, turnId: record.uuid, turn: 'open', pendingInput: state.queue.length > 0 || state.queueUnknown }
  }
  if (!state.turnId) {
    // Between turns Claude Code writes notices of its own while it waits for
    // input. They report on the closed turn; they are not new work.
    if (record.type === 'system' && ['away_summary', 'informational'].includes(record.subtype)) return null
    return ['assistant', 'user', 'system', 'api-request'].includes(record.type) ? unknown() : null
  }
  // Claude Code can write a record before its parent. A parent not yet seen
  // is awaited; the turn closes only once every awaited parent has arrived,
  // so a record from another turn still holds it.
  if (record.uuid != null) {
    if (!id(record.uuid) || !id(record.parentUuid) || state.records.size >= MAX_TURN_RECORDS) return unknown()
    if (!state.records.has(record.parentUuid)) state.awaited.add(record.parentUuid)
    state.records.add(record.uuid)
    state.awaited.delete(record.uuid)
  }
  // An API-error assistant record is Claude Code's own final reply, usage
  // limit or any other API failure: measured in real transcripts, it carries
  // stop_sequence and its own turn_duration follows, after which nothing
  // runs until someone writes. It therefore ends the turn exactly as a
  // successful reply does, for idle purposes; the close is marked as an
  // error so it is never read as success. A tool still open when it arrives
  // holds the turn as any open tool does (the turn_duration gate below).
  const apiErrorFinal = record.type === 'assistant' && record.isApiErrorMessage === true
  if ((!apiErrorFinal && (record.isApiErrorMessage === true || record.is_error === true || record.error))
    || (record.type === 'system' && record.subtype === 'compact_boundary')) return unknown()
  if (record.type === 'user' && results.length) {
    const closed = results.map(block => block.tool_use_id)
    if (!closed.every(id)) return unknown()
    for (const call of closed) state.tools.delete(call)
    return { ...base, closedToolIds: closed, work: true }
  }
  if (record.type === 'assistant') {
    const opened = blocks.filter(block => block?.type === 'tool_use').map(block => block.id)
    if (!opened.every(id)) return unknown()
    for (const call of opened) state.tools.add(call)
    const stop = record.message?.stop_reason
    // A stop sequence ends the reply the same way end_turn does; Claude Code
    // writes it for ordinary short replies and follows it with turn_duration.
    const final = stop === 'end_turn' || stop === 'stop_sequence' || apiErrorFinal
    if (stop != null && stop !== 'tool_use' && !final) return unknown()
    if (apiErrorFinal) state.errored = true
    else if (final) state.errored = false
    state.ended = final && opened.length === 0
    return { ...base, openedToolIds: opened, work: true }
  }
  if (record.type === 'system' && record.subtype === 'stop_hook_summary') {
    state.hookOK = Array.isArray(record.hookErrors) && record.hookErrors.length === 0
      && record.preventedContinuation === false && record.stopReason === ''
    return state.hookOK ? null : unknown()
  }
  if (record.type === 'system' && record.subtype === 'turn_duration') {
    const complete = state.correlated && state.ended && state.hookOK && state.tools.size === 0
      && state.queue.length === 0 && !state.queueUnknown && state.awaited.size === 0 && id(record.uuid)
    const outcome = complete && state.errored ? 'error' : undefined
    state.turnId = null
    state.records.clear()
    state.awaited.clear()
    state.errored = false
    return { ...base, turn: complete ? 'close' : 'unknown', ...(outcome ? { outcome } : {}) }
  }
  // These records carry transcript metadata, not an idle verdict. Their UUID
  // ancestry still participates in correlation above.
  if (METADATA_TYPES.has(record.type) || unrecognized) return null
  return unknown()
}
