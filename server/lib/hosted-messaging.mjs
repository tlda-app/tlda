import { createHash, randomUUID } from 'node:crypto'
import { parseFilter } from '../../shared/fleet-labels.mjs'
import { CHAT_TEXT_PROPERTIES, ROSTER_PROPERTIES } from '../../shared/fleet-messaging-schema.mjs'
import { readFleetRoster } from './fleet-roster-page.mjs'
import { normalizeThreadFilterExpression } from '../../mcp-server/lib/thread-filter-normalize.mjs'
import { announcePageJson } from '../../shared/pagination-announce.mjs'

const schema = properties => ({ type: 'object', properties, additionalProperties: false })
const annotations = { destructiveHint: false, openWorldHint: false }
export const HOSTED_MESSAGING_TOOLS = [
  { name: 'chat', description: 'Send canonical fleet chat with ordinary local recipient conventions, or amend your own message. Sender comes from your binding; references do not grant access. Reuse request_id and identical arguments after an uncertain send. Acceptance is not delivery or task completion.', inputSchema: schema(CHAT_TEXT_PROPERTIES), annotations: { ...annotations, readOnlyHint: false } },
  { name: 'roster', description: 'Discover fleet agents with the local roster filter and limit conventions, within the approved read and destination scope. Passive: no wake, heartbeat or mail acknowledgment.', inputSchema: schema(ROSTER_PROPERTIES), annotations: { ...annotations, readOnlyHint: true } },
]
function invalid(message) { throw Object.assign(new Error(message), { code: -32602, status: 400 }) }
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function exact(args, keys) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !keys.includes(key))) invalid('Invalid messaging arguments')
}

export function createHostedMessaging({ fleetStore, sendChat, active }) {
  async function allowedIds(binding) {
    if (!binding.fleetChat) invalid('Direct messaging scope is not configured for this binding')
    if (binding.fleetChat.mode === 'local') return null
    return new Set(await fleetStore.resolveChatRecipients(parseFilter(binding.fleetChat.to), { from: binding.recipientId, filter: binding.fleetChat.to }))
  }
  async function authorize(binding, recipients) {
    if (!await active(binding)) invalid('Recipient access was revoked')
    const allowed = await allowedIds(binding)
    if (allowed && recipients.some(id => !allowed.has(id))) invalid('Destination is outside the approved messaging scope')
  }
  async function reference(binding, id) {
    if (!Number.isSafeInteger(id) || id < 1) invalid('reply_to must be a canonical message ID')
    const event = await fleetStore.getEventById(id)
    if (!event || !['chat', 'amend'].includes(event.type) || !(binding.fleetRead === true || event.from === binding.recipientId || event.recipients?.includes(binding.recipientId))) invalid('Referenced message is not readable by this binding')
    return event
  }
  async function chat(binding, args) {
    exact(args, Object.keys(CHAT_TEXT_PROPERTIES))
    if (!binding.fleetChat) invalid('Direct messaging scope is not configured for this binding')
    if (typeof args.message !== 'string' || !args.message.trim() || args.message.length > 64000 || Buffer.byteLength(args.message) > 64000) invalid('Chat requires a message of at most 64000 UTF-8 bytes and characters')
    if (args.request_id !== undefined && (typeof args.request_id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(args.request_id))) invalid('Invalid request_id')
    const requestId = args.request_id ?? randomUUID()
    const max = args.max_recipients ?? 5
    if (!Number.isSafeInteger(max) || max < 1) invalid('max_recipients must be a positive integer')
    if (args.reply_to !== undefined) await reference(binding, args.reply_to)
    let payload, type = 'chat'
    if (args.amend_id !== undefined) {
      if (!Number.isSafeInteger(args.amend_id) || args.amend_id < 1 || args.to !== undefined || args.reply_to !== undefined) invalid('Amend requires amend_id and message, without to or reply_to')
      let original = await fleetStore.getEventById(args.amend_id)
      if (!original || original.from !== binding.recipientId) invalid('Amend requires a message sent by this binding')
      if (original.type === 'amend') original = await fleetStore.getEventById(original.metadata?.amends)
      if (!original || original.type !== 'chat' || original.from !== binding.recipientId) invalid('Cannot resolve original chat message')
      await authorize(binding, original.recipients)
      type = 'amend'
      payload = { from: binding.recipientId, event_id: original.id, message: args.message }
    } else {
      if (typeof args.to !== 'string' || !args.to.trim()) invalid('Chat requires to for a new message')
      let ast
      try { ast = parseFilter(args.to) } catch { invalid('Invalid to expression') }
      const recipients = await fleetStore.resolveChatRecipients(ast, { from: binding.recipientId, filter: args.to })
      if (!recipients.length) invalid('No recipients matched')
      if (recipients.length > max) invalid('Resolved recipients exceed max_recipients')
      await authorize(binding, recipients)
      payload = { from: binding.recipientId, to: args.to, max_recipients: max, message: args.message,
        ...(args.reply_to !== undefined ? { metadata: { reply_to: args.reply_to } } : {}) }
    }
    if (typeof sendChat !== 'function') throw Object.assign(new Error('Canonical fleet chat dispatcher is unavailable'), { code: -32603, status: 503 })
    // Preserve old reply's key when the same contextual send migrates names.
    const ref = args.reply_to !== undefined ? await reference(binding, args.reply_to) : null
    const legacyReply = type === 'chat' && ref?.recipients?.includes(binding.recipientId) && args.to === ref.from && max === 1
    payload._tempId = legacyReply
      ? 'hosted-reply-' + digest([binding.key, args.reply_to, requestId, args.message])
      : 'hosted-chat-' + digest([binding.key, type, requestId, payload])
    // Record the retry identity and payload fingerprint on the canonical event,
    // atomically with insertion. A stable ID cannot silently mean new content.
    const requestKey = 'hosted-request-' + digest([binding.key, requestId])
    payload.metadata = { ...payload.metadata, client_request_key: requestKey, client_request_hash: digest([type, payload]) }
    payload.operation_id = requestKey
    let result
    try { result = await sendChat(payload, { type, authorizeRecipients: recipients => authorize(binding, recipients) }) }
    catch (error) { if (error.code === 'request-id-conflict') invalid(error.message); throw error }
    return { ...result, request_id: requestId }
  }
  async function roster(binding, args) {
    exact(args, Object.keys(ROSTER_PROPERTIES))
    if (binding.fleetRead !== true) invalid('Fleet read access is not configured for this binding')
    if (!binding.fleetChat) invalid('Discovery scope is not configured for this binding')
    if (args.filter !== undefined && (typeof args.filter !== 'string' || !args.filter.trim())) invalid('Invalid roster filter')
    if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 500)) invalid('Roster limit must be between 1 and 500')
    const allowIds = binding.fleetChat ? await allowedIds(binding) : null
    const { nextCursor, ...result } = await readFleetRoster(fleetStore, { ...args, ...(args.filter !== undefined ? { filter: normalizeThreadFilterExpression(args.filter) } : {}) }, { allowIds })
    const more = !!nextCursor || result.shown < result.matched
    const nextCall = (args.limit ?? 50) < 500
      ? `roster(${JSON.stringify({ ...args, limit: Math.min(result.matched, 500) })})`
      : 'Narrow roster filter; limit is capped at 500.'
    return { ...result, has_more: more, pagination: announcePageJson({ shown: result.shown, total: result.matched, noun: 'agent row', nextCall }) }
  }
  return { tool: (binding, name, args) => name === 'chat' ? chat(binding, args) : roster(binding, args),
    tools: binding => HOSTED_MESSAGING_TOOLS.filter(tool => tool.name === 'chat' ? !!binding.fleetChat : !!binding.fleetChat && binding.fleetRead === true) }
}
