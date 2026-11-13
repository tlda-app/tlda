// Muse session activity source — map durable session records onto the same
// internal event shape consumed by the shared JSONL activity extractor.

import { editOperation, textChange } from './edit-operation.mjs'
import { activityResult } from '../shared/activity-result.mjs'
import { extractIdentityFromText } from './daemon-jsonl-hot-path.mjs'

const NATIVE_NAME_MAP = {
  bash: 'Bash',
  bash_input: 'BashOutput',
  edit_file: 'Edit',
  read_file: 'Read',
  read_skill: 'Skill',
  search: 'Grep',
  write_file: 'Write',
}

function timestamp(recordedAt) {
  const micros = Number(recordedAt)
  if (!Number.isFinite(micros)) return undefined
  return new Date(Math.floor(micros / 1000)).toISOString()
}

function parseArgs(value) {
  if (!value) return {}
  if (typeof value === 'object' && !Array.isArray(value)) return value
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return { _raw: String(value) }
  }
}

function normalizeInput(name, input, id) {
  if (!input || typeof input !== 'object') return {}
  // The shell row leads with the agent's own description of the call; without
  // it every one of the 1,674 bash calls in the catalogue read as bare commands.
  if (name === 'bash' && input.command != null) {
    const out = { command: input.command }
    if (input.description != null) out.description = input.description
    return out
  }
  if (name === 'bash_input') {
    return {
      session: input.session_id ?? input.sessionId ?? 'unknown',
      action: input.terminate
        ? 'stop'
        : (input.input == null || input.input === '' ? 'wait for output' : `send ${JSON.stringify(input.input)}`),
    }
  }
  // The Edit triple the diff card draws. The muse-native keys are renamed away
  // so the card shows one file and one diff, not both vocabularies; the
  // edit_operation hashes stay for edit attribution (the renderer keeps them
  // out of every argument view).
  if (name === 'edit_file') {
    const filePath = input.path ?? input.file_path
    if (filePath == null) return input
    const before = input.find ?? input.old_string ?? ''
    const after = input.replace ?? input.new_string ?? ''
    return {
      file_path: filePath,
      old_string: before,
      new_string: after,
      edit_operation: editOperation(name, id, [filePath], [textChange(filePath, before, after)]),
    }
  }
  if (name === 'write_file') {
    const filePath = input.path ?? input.file_path
    if (filePath == null) return input
    const { path: _dropped, ...rest } = input
    return {
      ...rest,
      file_path: filePath,
      edit_operation: editOperation(name, id, [filePath], [textChange(filePath, '', input.content || '')]),
    }
  }
  if (name === 'read_file') {
    const filePath = input.file_path ?? input.path
    const start = input.offset ?? input.start_line
    const end = input.end_line
    const maxLines = input.max_lines
    const limit = input.limit ?? (end != null ? Math.max(1, Number(end) - Number(start ?? 1) + 1) : maxLines)
    if (filePath == null && start == null && limit == null) return input
    const { path: _dropped, start_line: _s, end_line: _e, max_lines: _m, ...rest } = input
    return {
      ...rest,
      ...(filePath != null ? { file_path: filePath } : {}),
      ...(start != null ? { offset: start } : {}),
      ...(limit != null ? { limit } : {}),
    }
  }
  // The Skill card reads input.skill; the read_skill argument is `name`.
  if (name === 'read_skill') {
    if (input.name == null) return input
    return { skill: input.name }
  }
  // The search card reads the singular `path`; muse passes `paths`.
  if (name === 'search') {
    if (!Array.isArray(input.paths) || input.paths.length === 0 || input.path != null) return input
    const { paths, ...rest } = input
    return { ...rest, path: paths.map(String).join(', ') }
  }
  return input
}

// A bash result is JSON {exit_code, output, ...}: exit 0 is the row's outcome
// line, a non-zero exit is its failure. Anything unparseable carries no digest
// rather than a wrong one.
function bashExitOf(text) {
  if (!text) return null
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || !Number.isFinite(Number(parsed.exit_code))) return null
  const output = String(parsed.output ?? '').split('\n').map(line => line.trim()).find(Boolean) || ''
  return { code: Number(parsed.exit_code), output }
}

// A read result prefixes every line `N|`: the first and last numbers are the
// range. The end is the file's own end unless the result says more lines follow.
function readRangeOf(file, text) {
  if (file == null) return null
  const read = { file: String(file) }
  let start = null, end = null
  for (const match of String(text || '').matchAll(/^(\d+)\|/gm)) {
    const n = Number(match[1])
    if (start == null) start = n
    end = n
  }
  if (start == null) return read
  read.start = start
  read.end = end
  if (!/\(more lines below\)/.test(String(text || ''))) read.total = end
  return read
}

// The digest of what one call did, per shared/activity-result.mjs. Terminal
// facts (the failure reason) ride the terminal row; result-text facts (a shell
// exit, a read's lines) join on the completion the result batch releases.
function museResultForCall({ name, input, reason, text }) {
  let error = reason || null
  let line = null
  let read = null
  if (name === 'bash' && text != null) {
    const exit = bashExitOf(text)
    if (exit) {
      if (exit.code === 0) {
        if (!error) line = 'exit 0'
      } else if (!error) {
        error = exit.output ? `exit ${exit.code}: ${exit.output}` : `exit ${exit.code}`
      }
    }
  } else if (name === 'read_file' && text != null) {
    read = readRangeOf(input?.file_path ?? input?.path, text)
  }
  return activityResult({ error, line, read })
}

// Whether the result text says anything the terminal row does not already: a
// parsed shell exit, or a read's numbered lines. Other calls' completions would
// only repeat the terminal row, so no second row is emitted for them.
function completionSaysMore(name, input, reason, text) {
  if (name === 'bash') return reason == null && bashExitOf(text) != null
  if (name === 'read_file') return readRangeOf(input?.file_path ?? input?.path, text)?.start != null
  return false
}

export function createMuseRecordParser() {
  const pendingCalls = new Map()
  // Terminal facts per call until its result batch lands, so the result text
  // (a shell exit, a read's lines) can join the row as its digest. Entries pop
  // when their result arrives; a result that never lands (a crash between the
  // terminal write and its batch) orphans its entry, evicted oldest-first past
  // the cap. The terminal row itself always emits, so an orphan costs only the
  // digest, never the row.
  const pendingTerms = new Map()
  const PENDING_TERMS_MAX = 1000
  function rememberTerm(callId, term) {
    pendingTerms.set(callId, term)
    if (pendingTerms.size > PENDING_TERMS_MAX) pendingTerms.delete(pendingTerms.keys().next().value)
  }
  function toolUseBlock(callId, { name, input, status, reason, text }) {
    const result = museResultForCall({ name, input, reason, text })
    const block = {
      type: 'tool_use',
      name: NATIVE_NAME_MAP[name] || name,
      input,
      id: callId,
      status: result?.error ? 'error' : status,
      correlationId: callId,
    }
    if (result) block.result = result
    return block
  }
  // Display labels for live execution tasks, by task id. Tool executions
  // resolve from their committed input at started time; linked display
  // labels (reminders and the like) arrive on task_stream_linked. Pruned on
  // every task terminal event so entries live only for the task duration.
  const taskLabels = new Map()
  const backgroundedTasks = new Set()

  return function parseMuseRecord(record) {
    const ts = timestamp(record?.recorded_at)
    const payloadType = record?.payload_type
    const payload = record?.payload || {}

    if (payloadType === 'runtime.user_intent.accepted') {
      const text = (payload.refill_blocks || [])
        .filter(block => block?.kind === 'text')
        .map(block => block.text || '')
        .join('')
      return text ? { type: 'user', timestamp: ts, blocks: [{ type: 'text', text }] } : null
    }

    if (payloadType === 'runtime.session' && payload.kind === 'run') {
      const event = payload.event || {}
      if (event.kind === 'assistant_tool_calls_committed') {
        for (const call of event.tool_calls || []) {
          if (!call?.call_id) continue
          pendingCalls.set(call.call_id, { name: call.name, input: parseArgs(call.args) })
        }
        return null
      }
      if (event.kind === 'assistant_message_committed' && event.text) {
        return { type: 'assistant', timestamp: ts, blocks: [{ type: 'text', text: event.text }] }
      }
      if (event.kind === 'reasoning_summary_committed' && typeof event.text === 'string' && event.text.trim()) {
        return { type: 'assistant', timestamp: ts, blocks: [{ type: 'thinking', thinking: event.text.trim() }] }
      }
      // MSP-mapped terminals carry the provider's result text inline as
      // `record.result_text` (visibleOutput on the item). The durable path
      // never sets it — effect records hold no text there — so this branch
      // only fires for MSP-mapped records. Emitted as a tool_result block so
      // the extractor's pretty-print gate sees the same shape it sees for
      // durable tool results, plus the completion row when the text says more
      // than the terminal row, exactly as the durable batch below.
      if (event.kind === 'msp_tool_result_inline' && event.tool_call_id && event.text != null) {
        const held = pendingTerms.get(event.tool_call_id)
        if (held) pendingTerms.delete(event.tool_call_id)
        const resultBlock = { type: 'tool_result', id: event.tool_call_id, text: event.text, is_error: !!event.is_error }
        if (!held || !completionSaysMore(held.name, held.input, held.reason, event.text)) {
          return { type: 'user', timestamp: ts, blocks: [resultBlock] }
        }
        return {
          type: 'assistant',
          timestamp: ts,
          blocks: [toolUseBlock(event.tool_call_id, { ...held, text: event.text }), resultBlock],
        }
      }
      // write_todos is the one tool that never produces effect records: its
      // commit is followed by task records and this snapshot, never by a
      // terminal — so the terminal path below can never emit it. The snapshot
      // carries the same items array the commit did; emit it as the completed
      // call so the feed row exists for the arg summary to fill.
      if (event.kind === 'todo_snapshot_updated' && Array.isArray(event.items)) {
        const id = event.revision != null ? `todos:${event.revision}` : record.id
        return {
          type: 'assistant',
          timestamp: ts,
          blocks: [{
            type: 'tool_use',
            name: event.source_tool || 'write_todos',
            input: { todos: event.items },
            id,
            status: 'completed',
            correlationId: id,
          }],
        }
      }
      if (event.kind === 'tool_result_batch_committed') {
        // Result text is what result-built cards (screenshots, diffs) and
        // pretty-print bodies are made of; the muse parser used to drop it,
        // so those cards could never fire for muse. Emit one tool_result
        // block per id-bearing result — the extractor's noise and pretty
        // gates decide what Skip sees, and id-less results would be dropped
        // downstream anyway. Observed across 836 results in the wild:
        // {text, tool_call_id, tool_call_index} with no image parts;
        // revisit if image-bearing results appear.
        //
        // The batch also releases what the terminal could not say: a shell
        // exit, a read's lines. Each id that matches a remembered terminal
        // emits a completion row under the terminal row's own id, which the
        // client folds onto it; anything else emits only its tool_result, as
        // before. is_error comes from the terminal's outcome — the batch
        // carries no per-result flag.
        const uses = []
        const results = []
        for (const result of event.results || []) {
          if (!result?.tool_call_id) continue
          const held = pendingTerms.get(result.tool_call_id)
          if (held) pendingTerms.delete(result.tool_call_id)
          const text = result.text ?? ''
          if (held && completionSaysMore(held.name, held.input, held.reason, text)) {
            uses.push(toolUseBlock(result.tool_call_id, { ...held, text }))
          }
          results.push({ type: 'tool_result', id: result.tool_call_id, text, is_error: held ? held.status === 'error' : false })
        }
        if (!uses.length) return results.length ? { type: 'user', timestamp: ts, blocks: results } : null
        return { type: 'assistant', timestamp: ts, blocks: [...uses, ...results] }
      }
      // A failed turn ends the thread here: without this line a stalled
      // agent's thread just stops, with no word why.
      if (event.kind === 'model_failure_terminal_intent') {
        return {
          type: 'assistant',
          timestamp: ts,
          blocks: [{ type: 'text', text: `Stopped: ${event.reason || 'model call failed'}` }],
        }
      }
      // A linked display label names the task for later transitions. The
      // harness's own name wins over anything resolved later at started time.
      if (event.kind === 'task_stream_linked' && event.task_id && event.display?.label) {
        taskLabels.set(event.task_id, event.display.label)
        return null
      }
      // The pane's `Backgrounded` row. Observed in the wild only for tool
      // executions backgrounded past the foreground patience — reminders and
      // other silent background work never emit this event, so no role
      // filter is needed. The label resolves from the linked tool call.
      if (event.kind === 'task_backgrounded' && event.task_id) {
        backgroundedTasks.add(event.task_id)
        const label = taskLabels.get(event.task_id) || ''
        const id = `bg:${event.task_id}`
        return {
          type: 'assistant',
          timestamp: ts,
          blocks: [{
            type: 'tool_use',
            name: 'Backgrounded',
            input: label ? { description: label } : {},
            id,
            status: 'completed',
            correlationId: id,
          }],
        }
      }
      return null
    }

    // Task lifecycle records. Foreground executions complete here on every
    // tool call, so a row for each would double the feed — only tasks seen
    // backgrounded emit a Finished row. Labels prune on every terminal
    // event regardless, so the map cannot outlive its tasks.
    if (payloadType === 'runtime.session' && payload.kind === 'task') {
      const event = payload.event || {}
      const taskId = event.task_id
      if (!taskId) return null
      if (event.kind === 'completed' || event.kind === 'failed' || event.kind === 'cancelled') {
        const label = taskLabels.get(taskId) || ''
        const wasBackgrounded = backgroundedTasks.has(taskId)
        taskLabels.delete(taskId)
        backgroundedTasks.delete(taskId)
        if (!wasBackgrounded) return null
        const id = `fin:${taskId}`
        return {
          type: 'assistant',
          timestamp: ts,
          blocks: [{
            type: 'tool_use',
            name: 'Finished',
            input: label ? { description: label } : {},
            id,
            status: event.kind === 'failed' ? 'error' : 'completed',
            correlationId: id,
          }],
        }
      }
      return null
    }

    // Started records are dropped: the terminal record already carries the
    // outcome, so emitting both recorded every call twice, and the shared
    // extractor's result synthesis made it three rows. One call ingests one
    // row — the terminal — matching the serve path, which maps completions
    // only. The pending-calls entry still resolves the terminal's name/input.
    if (payloadType === 'tool_batch.effect.started') {
      const effect = payload.record || {}
      if (effect.task_id && effect.call_id && !taskLabels.has(effect.task_id)) {
        const pending = pendingCalls.get(effect.call_id) || {}
        const input = pending.input || {}
        // bash_input's readable content only exists post-normalization
        // (raw input is session handles); normalize is identity otherwise.
        const display = normalizeInput(pending.name || '', input, effect.call_id)
        taskLabels.set(effect.task_id,
          input.description || input.command || display.action || input.file_path || input.path || pending.name || effect.tool_name || '')
      }
      return null
    }
    if (payloadType !== 'tool_batch.effect.terminal') return null
    const effect = payload.record || {}
    const callId = effect.call_id || effect.effect_id || record.id
    const pending = pendingCalls.get(callId) || {}
    if (!effect.tool_name && !pending.name) return null
    const name = effect.tool_name || pending.name
    const input = normalizeInput(name, pending.input || {}, callId)
    pendingCalls.delete(callId)
    // The row emits here, at its own record, carrying what the terminal knows:
    // the failure reason. What only the result text knows (a shell exit, a
    // read's lines) joins on the completion row the result batch releases
    // under this same id, which the client folds onto this row.
    const held = {
      name,
      input,
      status: effect.outcome?.kind === 'failed' ? 'error' : 'completed',
      reason: effect.outcome?.reason || null,
    }
    rememberTerm(callId, held)
    return {
      type: 'assistant',
      timestamp: ts,
      blocks: [toolUseBlock(callId, held)],
    }
  }
}

export function museLoginMarkerFromRecord(record) {
  const event = record?.payload_type === 'runtime.session' ? record?.payload?.event : null
  if (event?.kind !== 'tool_result_batch_committed') return null
  for (const result of event.results || []) {
    const identity = extractIdentityFromText(result?.text)
    if (identity?.marker?.fleet_id && identity.marker.harness_kind === 'muse') return identity.marker
  }
  return null
}

export const parseMuseRecord = createMuseRecordParser()

export function parseMuseLine(line) {
  let record
  try { record = JSON.parse(line) } catch { return null }
  return parseMuseRecord(record)
}
