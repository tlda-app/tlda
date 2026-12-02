// Only harness-authored records and successful native tool results establish
// an exchange. A user quoting a wrapper or an assistant proposing a tool call
// has not sent a message.
function body(content) {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.filter(b => ['text', 'input_text', 'output_text'].includes(b?.type))
    .map(b => b.text).join('\n') : ''
}

function json(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return null }
}

const encrypted = 'Codex stored this message body encrypted'
function codexText(text) {
  return typeof text === 'string' && /^gAAAA[A-Za-z0-9_=-]{40,}$/.test(text) ? encrypted : text
}

export function nativeSubagentEvents(harness, record, state, child = null) {
  if (harness !== 'claude' && harness !== 'codex') return []
  const events = []
  const add = (kind, peer, direction, text, recordId, subject, observedChild = false) => {
    if (peer && typeof text === 'string' && text.trim() && recordId && record.timestamp) {
      events.push({ kind, peer, direction, text, record_id: String(recordId), timestamp: record.timestamp,
        ...(typeof subject === 'string' && subject ? { subject } : {}), ...(observedChild ? { observedChild } : {}) })
    }
  }
  const calls = state.nativeSubagentCalls ??= new Map()
  if (harness === 'claude') {
    const blocks = record.message?.content
    const result = record.toolUseResult
    if (record.type === 'assistant' && Array.isArray(blocks)) {
      for (const b of blocks) if (b.type === 'tool_use' && b.name === 'SendMessage') calls.set(b.id, b.input)
    }
    if (record.type !== 'user') return []
    if (child && record.isSidechain && record.agentId === child.harnessChildId && record.parentUuid === null &&
        !record.origin && typeof blocks === 'string') add('spawn', 'parent', 'to_child', blocks, record.uuid)
    if (result?.agentId && typeof result.prompt === 'string' && ['async_launched', 'completed'].includes(result.status)) {
      add('spawn', result.agentId, 'to_child', result.prompt, record.uuid, result.description, true)
      if (result.status === 'completed') add('return', result.agentId, 'to_parent', body(result.content), record.uuid)
    }
    if (Array.isArray(blocks)) for (const b of blocks) {
      if (b.type !== 'tool_result') continue
      const input = calls.get(b.tool_use_id)
      calls.delete(b.tool_use_id)
      if (!input || b.is_error || result?.success !== true || (input.type && input.type !== 'message')) continue
      const target = input.to || input.recipient
      if (child && ['parent', 'team-lead', child.parentSessionId].includes(target)) {
        add('message', 'parent', 'to_parent', input.message || input.content, b.tool_use_id)
      } else {
        add('message', result.resumedAgentId || target, 'to_child', input.message || input.content, b.tool_use_id)
      }
    }
    if (record.origin?.kind === 'task-notification' || record.isMeta) {
      const note = body(blocks)
      const id = /<task-id>([^<]+)<\/task-id>/.exec(note)?.[1]
      if (/<status>completed<\/status>/.test(note) && /<tool-use-id>/.test(note)) {
        add('return', id, 'to_parent', /<result>([\s\S]*?)<\/result>/.exec(note)?.[1], record.uuid)
      }
    }
    return events
  }

  const p = record.payload
  // Codex copies the parent's prefix (including its tool calls) on a full fork.
  if (child?.historyStart != null && record.ordinal < child.historyStart) return []
  const ownPath = child?.agentPath || '/root'
  const parentPath = ownPath.slice(0, ownPath.lastIndexOf('/'))
  if (record.type === 'event_msg' && p?.type === 'item_completed' && p.item?.type === 'SubAgentActivity') {
    const item = p.item
    if (item.agent_thread_id && item.agent_path) {
      (state.codexChildThreads ??= new Map()).set(item.agent_path, item.agent_thread_id)
    }
    return []
  }
  if (record.type !== 'response_item' || !p) return []
  if (p.type === 'agent_message') {
    const header = /^Message Type: (NEW_TASK|MESSAGE|FINAL_ANSWER)\nTask name: [^\n]+\nSender: [^\n]+\nPayload:\n?([\s\S]*)$/.exec(body(p.content))
    if (!header || p.recipient !== ownPath) return []
    const text = codexText(header[2]) || (p.content?.some(b => b.type === 'encrypted_content') ? encrypted : '')
    if (child && p.author === parentPath) {
      // NEW_TASK is also how Codex delivers followup_task on this same child.
      const first = header[1] === 'NEW_TASK' && !state.nativeBriefSeen
      if (header[1] === 'NEW_TASK') state.nativeBriefSeen = true
      add(first ? 'spawn' : 'message', 'parent', 'to_child', text, p.id || record.ordinal)
    } else if (typeof p.author === 'string' && p.author.slice(0, p.author.lastIndexOf('/')) === ownPath) {
      const threadId = state.codexChildThreads?.get(p.author)
      add(header[1] === 'FINAL_ANSWER' ? 'return' : 'message', threadId || p.author, 'to_parent', text, p.id || record.ordinal, null, Boolean(threadId))
    }
    return events
  }
  // The older Codex collaboration protocol addresses UUIDs. The newer
  // collaboration namespace delivers addressed agent_message records above.
  if (p.namespace === 'collaboration') return []
  if (p.type === 'function_call' && ['spawn_agent', 'send_input', 'wait', 'wait_agent'].includes(p.name)) {
    calls.set(p.call_id, { tool: p.name, input: json(p.arguments) || {} })
  }
  if (p.type !== 'function_call_output') return []
  const pending = calls.get(p.call_id)
  if (!pending) return []
  calls.delete(p.call_id)
  const output = json(p.output)
  if (!output || output.error) return []
  const { tool, input } = pending
  const text = codexText(input.message || input.items?.map(i => i.text).filter(Boolean).join('\n'))
  const turns = state.codexChildTurns ??= new Map()
  if (tool === 'spawn_agent' && output.agent_id) {
    turns.set(output.agent_id, p.call_id)
    add('spawn', output.agent_id, 'to_child', text, p.call_id, null, true)
  }
  if (tool === 'send_input' && output.submission_id) {
    const toParent = child && input.id === child.parentSessionId
    turns.set(input.id, p.call_id)
    add('message', toParent ? 'parent' : input.id, toParent ? 'to_parent' : 'to_child', text, p.call_id)
  }
  if (tool === 'wait' || tool === 'wait_agent') for (const [id, status] of Object.entries(output.status || {})) {
    // Multiple waits can report the same completion.
    add('return', id, 'to_parent', codexText(status?.completed), `completed:${id}:${turns.get(id) || ''}`)
  }
  return events
}
