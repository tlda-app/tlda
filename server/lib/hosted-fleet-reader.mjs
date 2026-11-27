import { eventBodyMarkdown } from '../../src/fleet/thread-markdown.mjs'
import { createHash } from 'node:crypto'

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum })
const schema = properties => ({ type: 'object', properties, additionalProperties: false })
const revision = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Use the preceding record window’s revision for continuation. Required when offset is greater than zero; refuses if the record changed.' }
const eventTypes = ['chat', 'amend', 'delegate', 'report', 'task_update', 'task_done', 'activity', 'login', 'register', 'lifecycle']
export const HOSTED_FLEET_READ_TOOLS = [
  { name: 'search', description: 'Search canonical fleet events involving one canonical agent within existing fleetRead access. Uses the local search engine’s default chat/delegation/report/task event types; excludes session files and document corpora. Read full matches with thread(message_id).',
    inputSchema: { ...schema({ query: { type: 'string', minLength: 2, maxLength: 500 }, agent_id: { type: 'string', pattern: '^fleet:[\\w-]+$' }, limit: integer(1, 50) }), required: ['query', 'agent_id'] }, annotations },
  { name: 'tasks', description: 'Read authoritative current fleet task ownership/status without updating presence or read state. List active tasks with cursor pagination, or read one complete task as a JSON text window using task_id and offset. Task status is not proof of completed work.',
    inputSchema: schema({ task_id: { type: 'string', maxLength: 200 }, cursor: { type: 'string', maxLength: 2048 }, limit: integer(1, 50), offset: integer(0, Number.MAX_SAFE_INTEGER), revision }), annotations },
  { name: 'thread', description: 'Read canonical history and recorded tool activity. Select exactly one canonical agent_id (all traffic involving that agent, not a two-party conversation), task_id (events attached to that task), or message_id. Pages select newest event IDs and display in ascending ID order; continue older history with next_before_id. This is insertion order; backfilled timestamps may differ. Message reads return complete JSON text in windows, including recorded tool input/result. Missing recorded results are not proof that a tool succeeded.',
    inputSchema: schema({ agent_id: { type: 'string', pattern: '^fleet:[\\w-]+$' }, task_id: { type: 'string', maxLength: 200 }, message_id: integer(1, Number.MAX_SAFE_INTEGER), before_id: integer(1, Number.MAX_SAFE_INTEGER), limit: integer(1, 50), types: { type: 'array', minItems: 1, maxItems: eventTypes.length, uniqueItems: true, items: { type: 'string', enum: eventTypes } }, offset: integer(0, Number.MAX_SAFE_INTEGER), revision }), annotations },
]
const keys = new Map(HOSTED_FLEET_READ_TOOLS.map(tool => [tool.name, Object.keys(tool.inputSchema.properties)]))
const WINDOW = 24000, PREVIEW = 1600
function invalid(message) { throw Object.assign(new Error(message), { code: -32602, status: 400 }) }
function metadata(value) { return typeof value === 'string' ? JSON.parse(value) : value || {} }
function window(record, offset = 0, expectedRevision) {
  const text = JSON.stringify(record)
  const revision = createHash('sha256').update(text).digest('hex')
  if (offset > 0 && !expectedRevision) invalid('Continuation requires the previous window revision')
  if (expectedRevision !== undefined && expectedRevision !== revision) invalid(`Record changed: requested revision ${expectedRevision}, observed revision ${revision}; restart at offset 0`)
  if (offset > text.length) invalid('offset exceeds record length')
  const end = Math.min(text.length, offset + WINDOW)
  return { id: record.id, revision, encoding: 'json', content: text.slice(offset, end), offset, total_chars: text.length, next_offset: end < text.length ? end : null }
}
function preview(text) {
  const value = String(text || '')
  return { text: value.slice(0, PREVIEW), text_truncated: value.length > PREVIEW }
}

// The one fleetRead gate: a binding that has it may read any fleet event
// through thread or search. The hosted attachment tool asks the same question.
export const hostedFleetReadAllowed = binding => binding?.fleetRead === true

export function createHostedFleetReader({ fleetStore, fleetSearchStore, now = Date.now }) {
  function historyWorker() {
    if (!fleetSearchStore) throw new Error('Hosted history/search unavailable: the isolated search worker was not configured')
    return fleetSearchStore
  }
  async function tool(binding, name, args = {}) {
    if (!hostedFleetReadAllowed(binding)) invalid('Fleet read access is not configured for this binding')
    if (!keys.has(name) || !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !keys.get(name).includes(key))) invalid('Invalid fleet read arguments')
    const limit = args.limit ?? 20
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalid('limit must be between 1 and 50')
    if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) invalid('Invalid offset')
    if (args.revision !== undefined && (typeof args.revision !== 'string' || !/^[a-f0-9]{64}$/.test(args.revision))) invalid('Invalid revision')
    if (args.task_id !== undefined && (typeof args.task_id !== 'string' || !args.task_id || args.task_id.length > 200)) invalid('Invalid task_id')
    const observed_at = new Date(now()).toISOString()
    if (name === 'search') {
      if (typeof args.query !== 'string' || args.query.length < 2 || args.query.length > 500 || typeof args.agent_id !== 'string' || !/^fleet:[\w-]+$/.test(args.agent_id)) invalid('Search requires query and canonical agent_id')
      const rows = await historyWorker().searchAll(args.query, { agent: args.agent_id, eventOnly: true, limit,
        _requestContext: { source: 'hosted-fleet', tool: name, agent: args.agent_id, queryLength: args.query.length, limit } })
      // Recheck the returned identity boundary before releasing snippets; no
      // local session corpus or search-derived reference can expand this scope.
      return { observed_at, results: rows.filter(row => row.source === 'fleet' && (row.from === args.agent_id || row.agentId === args.agent_id || row.recipients?.includes(args.agent_id)))
        .map(row => ({ id: row.id, type: row.type, timestamp: row.timestamp, ...preview(row.text), detail: { message_id: row.id } })) }
    }
    if (name === 'tasks') {
      if (args.task_id !== undefined) {
        if (args.cursor !== undefined || args.limit !== undefined) invalid('Task detail accepts only task_id and offset')
        const task = await fleetStore.getTask(args.task_id)
        if (!task) invalid('Task not found')
        return { observed_at, task: window(task, args.offset, args.revision) }
      }
      if (args.offset !== undefined || args.revision !== undefined) invalid('offset/revision require task_id')
      if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !args.cursor || args.cursor.length > 2048)) invalid('Invalid tasks cursor')
      let page
      try { page = await fleetStore.getActiveTasksPage({ limit, cursor: args.cursor }) }
      catch (error) { if (error.code === 'INVALID_CURSOR') invalid('Invalid tasks cursor'); throw error }
      return { observed_at, tasks: page.tasks.map(task => ({ id: task.id, agent: task.agent, delegated_by: task.delegated_by,
        description: preview(task.description), status: task.status, delegated_at: task.delegated_at, updated_at: task.updated_at,
        last_checked: task.last_checked, blocked: !!task.blockedBy?.length, detail: { task_id: task.id } })),
      total: await fleetStore.getActiveTaskCount(), next_cursor: page.nextCursor, has_more: !!page.nextCursor }
    }
    if (['agent_id', 'task_id', 'message_id'].filter(key => args[key] !== undefined).length !== 1) invalid('Select exactly one agent_id, task_id, or message_id')
    if (args.message_id !== undefined) {
      if (!Number.isSafeInteger(args.message_id) || args.message_id < 1 || args.before_id !== undefined || args.limit !== undefined || args.types !== undefined) invalid('Message detail accepts only message_id and offset')
      const event = await fleetStore.getEventById(args.message_id)
      if (!event) invalid('Message not found')
      return { observed_at, event: window(event, args.offset, args.revision) }
    }
    if (args.offset !== undefined || args.revision !== undefined) invalid('offset/revision require message_id')
    if (args.agent_id !== undefined && (typeof args.agent_id !== 'string' || !/^fleet:[\w-]+$/.test(args.agent_id))) invalid('agent_id must be a canonical fleet ID')
    if (args.before_id !== undefined && (!Number.isSafeInteger(args.before_id) || args.before_id < 1)) invalid('Invalid before_id')
    if (args.types !== undefined && (!Array.isArray(args.types) || !args.types.length || args.types.length > eventTypes.length || new Set(args.types).size !== args.types.length || args.types.some(type => !eventTypes.includes(type)))) invalid('Invalid event types')
    if (args.agent_id !== undefined && !await fleetStore.getAgent(args.agent_id)) invalid('Agent not found')
    if (args.task_id !== undefined && !await fleetStore.getTask(args.task_id)) invalid('Task not found')
    // History scans belong with search, not on the worker that persists and
    // delivers messages. A slow history page must not hold every inbox behind it.
    const rows = await historyWorker().getFleetEventsPage({ agent: args.agent_id, taskId: args.task_id, beforeId: args.before_id, limit: limit + 1, types: args.types || eventTypes,
      _requestContext: { source: 'hosted-fleet', tool: name, agent: args.agent_id, taskId: args.task_id, beforeId: args.before_id, limit, types: args.types || eventTypes } })
    const selected = rows.slice(0, limit)
    return { observed_at, order: 'newest IDs selected, ascending ID display', has_more: rows.length > limit,
      next_before_id: rows.length > limit ? selected.at(-1).id : null,
      messages: selected.reverse().map(event => ({ id: event.id, type: event.type, timestamp: event.timestamp, from: event.from,
        recipients: event.recipients.slice(0, 20), recipient_count: event.recipients.length, recipients_truncated: event.recipients.length > 20,
        agent_id: event.agent_id, task_id: event.task_id, ...preview(eventBodyMarkdown({ ...event, metadata: metadata(event.metadata) }, { limits: { arg: 600, result: 600 }, full: false })),
        detail: { message_id: event.id } })) }
  }
  return { tool, tools: binding => hostedFleetReadAllowed(binding) ? HOSTED_FLEET_READ_TOOLS : [] }
}
