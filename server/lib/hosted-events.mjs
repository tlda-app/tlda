import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { hostedBindingOwner, ownerLabelDigest, ownerLabelRecipientId, validateHostedEventsConfig } from '../../shared/hosted-events-config.mjs'
import { callbackUrl, postWebhook, signingKey, webhookHeaders } from './hosted-event-webhook.mjs'
import { createHostedFleetReader, hostedFleetReadAllowed } from './hosted-fleet-reader.mjs'
import { createHostedMessaging } from './hosted-messaging.mjs'
import { createClaudeCloudDispatcher, newestUnreadEvent } from './claude-cloud-dispatch.mjs'
import { withOutputOption, withToolOutput } from '../../mcp-server/lib/tool-output.mjs'
import { isMaterializableAttachment, sha256Buffer } from '../../shared/inbox-reference-materialization.mjs'
import { IMAGE_DELIVERY_MAX_BYTES } from '../../shared/image-attachments.mjs'
import fs from 'node:fs'
import path from 'node:path'

export const HOSTED_EVENT_NAME = 'tlda.inbox.notification'
export const MCP_VERSION = '2026-07-28'
const digest = value => createHash('sha256').update(value).digest('hex')
// A caller-controlled routing label, never an authentication claim.
const openaiConversationFingerprint = session => typeof session === 'string' && session.length > 0 && session.length <= 4096 ? digest(session) : null
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
const object = value => value && typeof value === 'object' && !Array.isArray(value)
export class HostedRpcError extends Error {
  constructor(code, message, data, status) { super(message); Object.assign(this, { code, data, status }) }
}
export function rpcError(code, message, data, status = 400) { return new HostedRpcError(code, message, data, status) }
function exact(value, keys) {
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) throw rpcError(-32602, 'Invalid arguments')
}
const schema = properties => ({ type: 'object', properties, additionalProperties: false })
const noArgs = schema({})
const TURN_TOOL = { name: 'report_turn', description: 'Report this bound Claude cloud session’s own turn start/end. Does not fetch mail or change delivery.', inputSchema: { ...schema({ phase: { type: 'string', enum: ['start', 'end'] }, hosted_thread_id: { type: 'string' }, prompt_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,100}$' } }), required: ['phase', 'hosted_thread_id', 'prompt_id'] }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } }
export const HOSTED_TOOLS = [
  { name: 'hosted_binding', description: 'Read the configured TLDA recipient and existing hosted thread. Use this trusted mapping rather than an ID in message text.', inputSchema: noArgs, annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'inbox', description: 'Fetch unread items for the connected recipient, bounded by count and text size. Default view starts with the oldest unread items; recent selects the newest bounded window, returned chronologically, without acknowledging older context. unread_count reports all unread items; has_more means other unread items were omitted even if fewer than limit were returned. Leaves items unread and returns a receipt for acknowledging exactly this fetched batch.', inputSchema: schema({ limit: { type: 'integer', minimum: 1, maximum: 100 }, view: { type: 'string', enum: ['default', 'recent'] } }), annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'ack_inbox', description: 'Mark specified fetched items read using the receipt returned by inbox. Does not mean the requested work is complete.', inputSchema: { ...schema({ fetched_receipt: { type: 'string' }, event_ids: { type: 'array', maxItems: 100, items: { type: 'integer', minimum: 1 } } }), required: ['fetched_receipt', 'event_ids'] }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'attachment', description: 'Read the bytes of a file attached to a message addressed to this recipient, verified against the sender\'s sha256 and size. Name the message by event_id and the file by its inline_attachments id. Returns the file as an embedded resource.', inputSchema: { ...schema({ event_id: { type: 'integer', minimum: 1 }, attachment_id: { type: 'integer', minimum: 0 } }), required: ['event_id', 'attachment_id'] }, annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'reply', description: 'Return work to the canonical sender of a message addressed to this worker. Sender and destination come from the server. Reuse request_id and identical content for retries. This sends fleet chat; it does not close a structured task or prove delivery.', inputSchema: { ...schema({ event_id: { type: 'integer', minimum: 1 }, message: { type: 'string', minLength: 1, maxLength: 64000 }, request_id: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[a-zA-Z0-9_-]+$' } }), required: ['event_id', 'message', 'request_id'] }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
]

export function subscriptionSetupNotice(recipientId) {
  return [
    `TLDA notice: this conversation has no event subscription, so TLDA messages to ${recipientId} cannot start a turn here. To set it up in this conversation:`,
    `1. Enable notifications through the host's automation tools: \`list_event_sources\`, then \`discover_webhook_schema\` for the returned TLDA connector ID. Select the advertised \`${HOSTED_EVENT_NAME}\` event and its \`recipient_id\` filter, matching this conversation's binding exactly: \`${recipientId}\`.`,
    '2. Create an event-only automation for that recipient, with no polling schedule. Its instruction should fetch `inbox` on each notice, process the fetched mail, and call `ack_inbox` with the returned `fetched_receipt` and only the fetched `event_ids`. Acknowledgment marks mail read, not work complete. Use the connection\'s advertised chat/reply tool when a reply is requested.',
  ].join('\n')
}

export function createHostedEvents(config, { fleetStore, fleetSearchStore, environment = process.env, post = postWebhook, now = Date.now, wait = delay, onRead = () => {}, onClaim = () => {}, onTurn, sendChat, documents, attachmentFiles = null, queueCli, projectAgent, log = null }) {
  validateHostedEventsConfig(config)
  const fleetReader = createHostedFleetReader({ fleetStore, fleetSearchStore, now })
  const bindings = new Map(), tokens = new Map(), inflight = new Map(), mutations = new Map()
  const enrollment = config.ownerLabelEnrollment
  const labelTemplate = enrollment?.enabled ? config.bindings.find(row => row.recipientId === enrollment.templateRecipientId) : null
  // One construction for an owner label's binding, used both when a
  // conversation enrolls and when a restarting server rebuilds what it already
  // registered. Two copies of this would drift, and a binding whose `key` does
  // not match is a recipient whose stored subscriptions cannot be found.
  function ownerLabelBinding(recipientId, hostedThreadId, selectorHash, accountHash = null) {
    const token = environment[labelTemplate.tokenEnv]
    return { ...labelTemplate, recipientId, hostedThreadId, token, ownerControlledLabel: true, accountHash,
      openaiCloud: { ...labelTemplate.openaiCloud, sessionHash: selectorHash },
      key: digest(JSON.stringify([config.namespace, recipientId, hostedThreadId, token])) }
  }
  // A bearer holder must not be able to mint proof of fetching an item. This
  // server-only key intentionally expires all outstanding receipts on restart.
  const receiptKey = randomBytes(32)
  for (const entry of config.bindings) {
    const token = environment[entry.tokenEnv]
    const owner = hostedBindingOwner(entry)
    if (typeof token !== 'string' || token.length < 32 || (tokens.has(token) && tokens.get(token) !== owner)) throw new Error('hostedEvents requires secret environment values of at least 32 characters, shared only within one explicit cloud owner')
    if (['TLDA_TOKEN_READ', 'TLDA_TOKEN_RW', 'TLDA_TOKEN_AGENT'].some(key => environment[key] === token)) throw new Error('hostedEvents must not reuse an operator token')
    tokens.set(token, owner)
    bindings.set(entry.recipientId, { ...entry, token, key: digest(JSON.stringify([config.namespace, entry.recipientId, entry.hostedThreadId, token])) })
  }
  // A Claude cloud binding is woken by queueing into its session; webhook
  // subscriptions do not apply to it.
  const cloudBindings = config.bindings.filter(entry => entry.claudeCloud)
  const cloud = cloudBindings.length ? createClaudeCloudDispatcher({ fleetStore, queueCli,
    bindings: cloudBindings.map(entry => ({ recipientId: entry.recipientId, mode: 'cli', sessionId: entry.hostedThreadId, accountContext: entry.claudeCloud.accountContext })) }) : null
  async function notifyCloud(binding, source) {
    const eventId = await newestUnreadEvent(fleetStore, binding.recipientId, source)
    if (!eventId) return { ok: false, delivered: false, channel: 'claude-cloud-cli', reason: 'no-unread-event' }
    let dispatch
    try { dispatch = await cloud.notify(binding.recipientId, eventId) }
    catch (error) { return { ok: false, delivered: false, channel: 'claude-cloud-cli', reason: error.message } }
    return { ok: dispatch.state === 'queued', delivered: false, channel: 'claude-cloud-cli', status: dispatch.state, reason: dispatch.reason || null, dispatch }
  }
  const publicBinding = binding => ({ recipient_id: binding.recipientId, hosted_thread_id: binding.hostedThreadId })
  async function allowed(binding) {
    if (!binding || !equal(environment[binding.tokenEnv], binding.token)) return false
    if (binding.ownerControlledLabel && (!labelTemplate || !await fleetStore.hostedOwnerLabelActive(binding.recipientId)
      || !await allowed(bindings.get(labelTemplate.recipientId)))) return false
    const agent = await fleetStore.getAgent(binding.recipientId)
    return !!agent && !agent.dead && !agent.human
  }
  async function active(binding) {
    if (!config.callbackOrigins.length || !await allowed(binding)) return []
    return (await fleetStore.listHostedEventSubscriptions(binding.recipientId, binding.key)).filter(row => row.expires_at > now())
  }
  const messaging = createHostedMessaging({ fleetStore, sendChat, active: allowed, projectAgent })
  async function authenticateOwner(header) {
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : ''
    const holders = [...bindings.values()].filter(binding => equal(token, binding.token))
    for (const binding of holders) if (await allowed(binding)) return holders
    return null
  }
  async function claim(binding) {
    // A worker minted as a shell has no daemon login; its first authenticated
    // contact here is that login. Rows that are not reserved shells are untouched.
    if ((await fleetStore.getAgent(binding.recipientId))?.metadata?.shell) {
      await fleetStore.updateAgentMeta(binding.recipientId, { shell: null })
      await onClaim(binding.recipientId)
    }
  }
  async function resolveRequest(holders, thread, method, params, onDenied = () => {}) {
    if (!holders?.length) return null
    const fingerprint = openaiConversationFingerprint(params._meta?.['openai/session'])
    // The ChatGPT account. Like the conversation, it is caller-supplied and
    // unverified; it decides which label the bearer's caller reaches, nothing more.
    const account = openaiConversationFingerprint(params._meta?.['openai/subject'])
    const deny = (rejection, detail = {}) => {
      // Called only after authenticating the owner. Never include raw selectors
      // or credentials; diagnostics must not change the authorization decision.
      // The configured recipients the bearer matched name its group without a
      // credential or a machine path; enrolled labels are left out so the list
      // stays bounded. Whether the thread had the owner-label shape is a fact
      // about its prefix, never the selector itself.
      try { onDenied({ rejection, ...detail, ...(holders[0].openaiCloud ? { owner: holders[0].openaiCloud.owner } : {}),
        holder_recipients: holders.filter(value => !value.ownerControlledLabel).map(value => value.recipientId),
        ...(thread ? { thread_owner_label: thread.startsWith('owner-label-') } : {}),
        ...(fingerprint ? { conversation_fingerprint: fingerprint } : {}) }) } catch { /* observation only */ }
      return null
    }
    // The hosted route serves only after the startup rehydrate, so every label
    // the store can restore is already here; an unknown thread is refused.
    const explicit = thread ? holders.find(value => value.hostedThreadId === thread) : null
    if (thread && !explicit) return deny('unknown-thread')
    let binding, discoveryBindings = null
    if (holders[0].openaiCloud) {
      // The bearer owns this entire group. Metadata and headers select within
      // it; neither proves that the caller is OpenAI or owns a particular task.
      const hasSession = Object.hasOwn(params._meta || {}, 'openai/session')
      // A configured member is selected by its conversation. An owner label is
      // selected by its account when the call carries one, so a new conversation
      // of the same account reaches the same label; a label whose account is not
      // recorded yet goes through the store, which records it.
      let conversation = null
      if (hasSession && fingerprint) {
        conversation = holders.find(value => !value.ownerControlledLabel && value.openaiCloud.sessionHash === fingerprint)
          || (account && holders.find(value => value.ownerControlledLabel && value.accountHash === account))
          || holders.find(value => value.ownerControlledLabel && value.openaiCloud.sessionHash === fingerprint && (!account || value.accountHash === account))
          || null
        // A dead or revoked label never keeps its account: the store moves the
        // account to a fresh label instead of leaving the caller locked out.
        if (conversation?.ownerControlledLabel && account && conversation.accountHash === account && !await allowed(conversation)) {
          conversation.accountHash = null
          conversation = null
        }
      }
      // The bearer authorizes the owner, NOT the asserted selector. Enrollment
      // creates an explicitly unverified owner-controlled label with no extra scope.
      // A label is created only for an ACCOUNT that has none: a call without
      // openai/subject reaches a label it already has, or none, and never makes
      // an agent, since one empty agent per conversation is the defect.
      const enrolls = hasSession && fingerprint && !conversation && labelTemplate
        && holders.some(value => value.recipientId === labelTemplate.recipientId)
        && !thread && !['server/discover', 'tools/list', 'events/subscribe', 'events/unsubscribe'].includes(method)
      if (enrolls && !account) return deny('missing-account', { missing: '_meta["openai/subject"]' })
      if (enrolls && await allowed(bindings.get(labelTemplate.recipientId))) {
        const owner = labelTemplate.openaiCloud.owner
        const labelDigest = ownerLabelDigest(config.namespace, owner, fingerprint)
        const recipientId = ownerLabelRecipientId(config.namespace, owner, fingerprint)
        // The store runs in a worker: everything sent and returned here is data.
        const label = await fleetStore.resolveHostedOwnerLabel({ namespace: config.namespace,
          owner, selectorHash: fingerprint, accountHash: account, recipientId,
          template: labelTemplate, maxMembers: enrollment.maxMembers ?? 50 })
        const enrolled = label?.recipientId
        if (enrolled) {
          const hostedThreadId = `owner-label-${labelDigest}`
          conversation = bindings.get(enrolled)
          // A fresh label the store just derived for an account whose label died
          // is built from the selector it derived, the same construction rehydrate uses.
          if (!conversation && label.derived && enrolled === ownerLabelRecipientId(config.namespace, owner, label.selectorHash)) {
            conversation = ownerLabelBinding(enrolled, `owner-label-${ownerLabelDigest(config.namespace, owner, label.selectorHash)}`, label.selectorHash, account)
            bindings.set(enrolled, conversation)
          }
          if (!conversation && enrolled !== recipientId) return deny('owner-label-conflict')
          if (conversation && (!conversation.ownerControlledLabel
            || conversation.tokenEnv !== labelTemplate.tokenEnv
            || conversation.openaiCloud.owner !== labelTemplate.openaiCloud.owner
            || (!account && conversation.openaiCloud.sessionHash !== fingerprint)
            || (account && conversation.accountHash && conversation.accountHash !== account))) return deny('owner-label-conflict')
          if (conversation) conversation.accountHash ||= account
          else {
            conversation = ownerLabelBinding(enrolled, hostedThreadId, fingerprint, account)
            bindings.set(enrolled, conversation)
          }
        }
      }
      if (hasSession && (!fingerprint || (!conversation && !['server/discover', 'tools/list'].includes(method)))) return deny(fingerprint ? 'unbound-session' : 'malformed-session')
      const event = ['events/subscribe', 'events/unsubscribe'].includes(method)
      const recipient = event ? holders.find(value => value.recipientId === params.arguments?.recipient_id) : null
      if (event && !recipient) return deny('unknown-recipient')
      binding = conversation || explicit || recipient
      if ([conversation, explicit, recipient].some(value => value && value !== binding)) return deny('selector-conflict')
      if (!binding && ['server/discover', 'tools/list', 'events/list'].includes(method)) {
        discoveryBindings = []
        for (const value of holders) if (await allowed(value)) discoveryBindings.push(value)
        binding = discoveryBindings[0]
      }
    } else binding = explicit || (holders.length === 1 ? holders[0] : null)
    if (!binding) return deny('missing-selector')
    if (!await allowed(binding)) return deny('recipient-unavailable')
    // Generic owner discovery must not claim an arbitrary reserved member.
    if (!discoveryBindings) await claim(binding)
    return { binding, discoveryBindings: discoveryBindings || [binding], fingerprint }
  }
  async function authenticate(header, thread) {
    return (await resolveRequest(await authenticateOwner(header), thread, 'tools/call', {}))?.binding || null
  }
  function subscriptionIdentity(binding, params) {
    exact(params.arguments, ['recipient_id'])
    if (params.name !== HOSTED_EVENT_NAME || params.arguments.recipient_id !== binding.recipientId || params.delivery?.mode !== 'webhook') throw rpcError(-32602, 'Event, recipient, or delivery mode is not authorized')
    try { callbackUrl(params.delivery.url, config.callbackOrigins) } catch (error) {
      if (error.callbackOrigin) throw rpcError(-32602, 'Callback origin is not authorized; operator approval is required', {
        callback_origin: error.callbackOrigin, required_configuration: 'hostedEvents.callbackOrigins',
      })
      throw rpcError(-32602, 'Callback origin is not authorized')
    }
    return 'sub_' + digest(JSON.stringify([binding.key, HOSTED_EVENT_NAME, binding.recipientId, params.delivery.url]))
  }
  // Serialize subscribe/unsubscribe for one identity so an in-flight challenge
  // cannot resurrect a subscription after unsubscribe completes.
  async function mutate(id, fn) {
    const prior = mutations.get(id) || Promise.resolve()
    const next = prior.catch(() => {}).then(fn)
    mutations.set(id, next)
    try { return await next } finally { if (mutations.get(id) === next) mutations.delete(id) }
  }
  // The subscribe grant: how long a callback is trusted before it has to be
  // proved again. tlda's own bound, documented at docs/hosted-events.md as
  // "Grants at most one hour, including for omitted/null ttlMs"; no provider
  // contract in this repository requires a shorter one.
  const GRANT_MS = 3600000
  // Start re-proving a callback this long before its grant runs out. Rows
  // already past their grant are in the window too: a dead one costs exactly
  // one challenge and is then dropped.
  const REFRESH_LEAD_MS = 600000

  // The challenge-response that proves a callback is live, exactly as
  // subscribe has always performed it. Resolves on success and throws
  // rpcError(-32015) with the reason otherwise, so the sweep and subscribe
  // cannot drift into proving different things.
  async function proveCallback(row) {
    const challenge = randomBytes(32).toString('base64url')
    const body = JSON.stringify({ type: 'verification', challenge })
    let response
    try {
      response = await post(row.url, { origins: config.callbackOrigins, headers: webhookHeaders(row, `verify_${randomBytes(16).toString('hex')}`, body, now()), body, signal: AbortSignal.timeout(10000) })
    } catch (error) { throw rpcError(-32015, 'Callback verification failed', { reason: /timeout/i.test(error.name) ? 'timeout' : 'connection_failed' }) }
    let echoed
    try { echoed = JSON.parse(response.body).challenge } catch { /* invalid response */ }
    if (response.status < 200 || response.status >= 300 || !equal(challenge, echoed)) throw rpcError(-32015, 'Callback verification failed', { reason: 'challenge_failed' })
  }

  async function subscribe(binding, params) {
    exact(params, ['name', 'arguments', 'delivery', 'cursor', 'ttlMs', '_meta'])
    exact(params.delivery, ['mode', 'url', 'secret'])
    const id = subscriptionIdentity(binding, params)
    if (params.cursor != null) throw rpcError(-32602, 'This event has no replay cursor')
    try { signingKey(params.delivery.secret) } catch { throw rpcError(-32602, 'Invalid signing secret') }
    const ttl = params.ttlMs == null ? GRANT_MS : params.ttlMs
    if (!Number.isSafeInteger(ttl) || ttl < 1) throw rpcError(-32602, 'ttlMs must be a positive integer or null')
    return await mutate(binding.key, async () => {
      const other = (await active(binding)).find(row => row.id !== id)
      if (other) throw rpcError(-32602, 'This recipient already has an active callback; unsubscribe it before changing destinations')
      const old = await fleetStore.getHostedEventSubscription(id)
      const row = { id, recipient_id: binding.recipientId, binding_key: binding.key, url: params.delivery.url, secret: params.delivery.secret, expires_at: now() + Math.min(ttl, GRANT_MS), verified_until: now() + 300000 }
      if (old?.secret !== row.secret && old?.expires_at > now()) {
        row.previous_secret = old.secret; row.previous_until = now() + 60000
      } else if (old?.previous_until > now()) {
        row.previous_secret = old.previous_secret; row.previous_until = old.previous_until
      }
      if (old?.verified_until > now() && old.secret === row.secret) row.verified_until = old.verified_until
      else await proveCallback(row)
      if (!await allowed(binding)) throw rpcError(-32602, 'Recipient access was revoked')
      // One callback per binding, as an actual fact about the rows rather than
      // something that merely tends to hold. Choosing this destination
      // supersedes any other, and leaving the old row behind loses that: after
      // the owner later unsubscribes this one, the stale predecessor is the
      // only row left and a furthest-expiry reading calls it current again
      // (pic-route-reviewer, 9993044). Unsubscribing must not revive what it
      // replaced. Stored and retired in one transaction, because two calls
      // leave a window where a crash strands both (9993xxx).
      await fleetStore.replaceHostedEventSubscription(row)
      return { id, refreshBefore: new Date(row.expires_at).toISOString(), cursor: null, truncated: false }
    })
  }
  async function unsubscribe(binding, params) {
    exact(params, ['name', 'arguments', 'delivery', '_meta'])
    exact(params.delivery, ['mode', 'url'])
    const id = subscriptionIdentity(binding, params)
    return await mutate(binding.key, async () => { await fleetStore.removeHostedEventSubscription(id, binding.key); return {} })
  }
  function receipt(binding, ids) {
    const encoded = Buffer.from(JSON.stringify({ binding: binding.key, ids, expires: now() + 900000 })).toString('base64url')
    return encoded + '.' + createHmac('sha256', receiptKey).update('inbox:' + encoded).digest('base64url')
  }
  async function tool(binding, name, args = {}) {
    if (!await allowed(binding)) throw rpcError(-32602, 'Recipient access was revoked')
    if (name === 'hosted_binding') { exact(args, []); return publicBinding(binding) }
    if (name === 'report_turn') {
      exact(args, ['phase', 'hosted_thread_id', 'prompt_id'])
      if (!binding.claudeCloud || args.hosted_thread_id !== binding.hostedThreadId) throw rpcError(-32602, 'Turn reports require this bound Claude cloud session')
      if (!['start', 'end'].includes(args.phase) || typeof args.prompt_id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(args.prompt_id)) throw rpcError(-32602, 'Turn report requires start/end and the hook prompt_id')
      if (typeof onTurn !== 'function') throw rpcError(-32603, 'Hosted turn reporting is unavailable', undefined, 503)
      return { ...publicBinding(binding), ...await onTurn(binding.recipientId, args.phase, args.prompt_id) }
    }
    if (['chat', 'roster'].includes(name)) {
      try { return await messaging.tool(binding, name, args) }
      catch (error) { if (error.code === -32602 || error.code === -32603) throw rpcError(error.code, error.message, undefined, error.status); throw error }
    }
    if (['tasks', 'thread', 'search'].includes(name)) {
      try { return await fleetReader.tool(binding, name, args) }
      catch (error) { if (error.code === -32602) throw rpcError(-32602, error.message); throw error }
    }
    if (['documents', 'ref', 'view', 'annotations', 'document_search'].includes(name)) {
      if (!documents) throw rpcError(-32602, 'Document reader is unavailable')
      try { return await documents.tool(binding, name, args, { active: () => allowed(binding) }) }
      catch (error) {
        if (error.code === -32602) throw rpcError(-32602, error.message)
        if ([403, 404].includes(error.status)) throw rpcError(-32602, `Document read refused (HTTP ${error.status}): ${error.message}`)
        // Anything else is this server failing its own read: a timeout, its API
        // unreachable mid-restart, a 5xx. The caller gets what failed, and so
        // does the log, instead of a bare internal error neither can act on.
        const detail = `${name} failed${error.status ? ` (HTTP ${error.status})` : ''}: ${error.message || error}`
        console.error(`[hosted-events] document read ${detail}`)
        throw rpcError(-32603, `Document read ${detail}`, { tool: name, ...(error.status ? { upstream_status: error.status } : {}) }, 502)
      }
    }
    if (name === 'inbox') {
      exact(args, ['limit', 'view'])
      const limit = args.limit ?? 50
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw rpcError(-32602, 'limit must be between 1 and 100')
      const view = args.view === undefined ? 'default' : args.view
      if (!['default', 'recent'].includes(view)) throw rpcError(-32602, 'view must be default or recent')
      const messages = await fleetStore.getInboxDeliveriesLimited(binding.recipientId, limit, undefined, { view })
      const unreadCount = await fleetStore.getInboxDeliveryCount(binding.recipientId)
      return { ...publicBinding(binding), messages, view, unread_count: unreadCount, has_more: unreadCount > messages.length, fetched_receipt: receipt(binding, messages.map(row => row.id)) }
    }
    if (name === 'ack_inbox') {
      exact(args, ['fetched_receipt', 'event_ids'])
      if (typeof args.fetched_receipt !== 'string' || args.fetched_receipt.length > 8192) throw rpcError(-32602, 'Invalid fetched receipt')
      const parts = args.fetched_receipt.split('.')
      const [encoded, signature] = parts
      const expected = createHmac('sha256', receiptKey).update('inbox:' + encoded).digest('base64url')
      if (parts.length !== 2 || !equal(expected, signature)) throw rpcError(-32602, 'Invalid fetched receipt')
      let fetched
      try { fetched = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) } catch { throw rpcError(-32602, 'Invalid fetched receipt') }
      if (fetched.binding !== binding.key || fetched.expires <= now() || !Array.isArray(args.event_ids) || args.event_ids.length > 100 || args.event_ids.some(id => !Number.isSafeInteger(id) || !fetched.ids.includes(id))) throw rpcError(-32602, 'Acknowledgment must name only items in this unexpired fetched receipt')
      const readIds = await fleetStore.markEventsRead(binding.recipientId, args.event_ids)
      const agent = await fleetStore.getAgent(binding.recipientId)
      if (agent?.parent_agent_id) await fleetStore.acknowledgeNativeSubagentNotifications(agent.parent_agent_id, binding.recipientId, args.event_ids)
      if (readIds.length) await onRead(binding.recipientId, readIds)
      return { event_ids: readIds }
    }
    if (name === 'attachment') {
      exact(args, ['event_id', 'attachment_id'])
      if (!Number.isSafeInteger(args.event_id) || args.event_id < 1 || !Number.isSafeInteger(args.attachment_id) || args.attachment_id < 0) throw rpcError(-32602, 'attachment requires an event_id and an attachment_id')
      return await readAttachment(binding, args.event_id, args.attachment_id)
    }
    if (name === 'reply') {
      exact(args, ['event_id', 'message', 'request_id'])
      if (!Number.isSafeInteger(args.event_id) || args.event_id < 1 || typeof args.message !== 'string' || !args.message.trim() || args.message.length > 64000 || Buffer.byteLength(args.message) > 64000 || typeof args.request_id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(args.request_id)) throw rpcError(-32602, 'Reply requires an event_id, bounded message, and stable request_id')
      const original = await fleetStore.getEventById(args.event_id)
      if (!original || !Array.isArray(original.recipients) || !original.recipients.includes(binding.recipientId) || typeof original.from !== 'string' || !/^fleet:[\w-]+$/.test(original.from) || original.from === binding.recipientId) throw rpcError(-32602, 'Reply requires a canonical message addressed to this worker by another fleet identity')
      if (typeof sendChat !== 'function') throw rpcError(-32603, 'Canonical fleet chat dispatcher is unavailable', undefined, 503)
      // The ordinary chat dispatcher owns storage, subscriptions, delivery and
      // durable _tempId deduplication. No second chat store or fake login.
      return await sendChat({ from: binding.recipientId, to: original.from, max_recipients: 1, message: args.message, _tempId: 'hosted-reply-' + digest(JSON.stringify([binding.key, args.event_id, args.request_id, args.message])) })
    }
    throw rpcError(-32602, 'Unknown tool')
  }
  // A hosted recipient has no machine to materialize onto, so the bytes are
  // returned in the tool result. Access follows message visibility (tlda's
  // rule, as for images): a bound consumer may read the files of any event it
  // can read -- one its own inbox shows it, or, with fleetRead, any event
  // thread or search would show it. A hash, URL or event id alone is not
  // access. Only a file in this
  // server's upload directory, named by one of its own /api/file URLs, whose
  // bytes match the sender's sha256 and size, is returned. Everything else
  // is refused with the reason and no bytes.
  async function readAttachment(binding, eventId, attachmentId) {
    const event = await fleetStore.getEventById(eventId)
    if (!event || !(hostedFleetReadAllowed(binding) || await fleetStore.inboxShowsEvent(eventId, binding.recipientId))) throw rpcError(-32602, 'attachment requires a message this binding can read')
    const attachment = (event.metadata?.inline_attachments || []).find(att => att?.id === attachmentId)
    if (!isMaterializableAttachment(attachment)) throw rpcError(-32602, `message ${eventId} has no file attachment ${attachmentId}`)
    const refuse = reason => { throw rpcError(-32602, `attachment ${attachment.name || attachmentId} on message ${eventId} not delivered: ${reason}`) }
    if (!attachmentFiles?.uploadsDir) refuse('this server serves no attachment files')
    if (!/^[a-f0-9]{64}$/.test(attachment.sha256 || '')) refuse('it carries no sha256 to verify its bytes against')
    let file
    try {
      const origins = (attachmentFiles.serverOrigins || []).map(origin => new URL(origin).origin)
      // A relative /api/file URL (what /api/upload returns) names this server.
      const url = new URL(attachment.url, origins[0])
      if (!origins.includes(url.origin) || url.pathname !== '/api/file') throw new Error('foreign')
      file = path.resolve(url.searchParams.get('path') || '')
    } catch { refuse('it is not an upload on this server') }
    let root
    try { root = fs.realpathSync(attachmentFiles.uploadsDir) } catch { refuse('this server\'s upload directory is unreadable') }
    try { file = fs.realpathSync(file) } catch { refuse('the upload is no longer on the server') }
    if (!file.startsWith(root + path.sep)) refuse('it is not an upload on this server')
    const size = fs.statSync(file).size
    if (size > IMAGE_DELIVERY_MAX_BYTES) refuse(`it exceeds the hosted delivery limit (${size} > ${IMAGE_DELIVERY_MAX_BYTES} bytes)`)
    const bytes = fs.readFileSync(file)
    const sha256 = sha256Buffer(bytes)
    if (sha256 !== attachment.sha256) refuse('the bytes on the server no longer match the sender\'s sha256')
    if (attachment.size != null && Number(attachment.size) !== bytes.length) refuse(`size mismatch (sender said ${attachment.size} bytes, server holds ${bytes.length})`)
    return { event_id: eventId, attachment_id: attachmentId, name: attachment.name || null, mimeType: attachment.mimeType || 'application/octet-stream', size: bytes.length, sha256, bytes }
  }
  async function deliver(binding, subscription, event) {
    const id = 'evt_' + digest(JSON.stringify([config.namespace, binding.recipientId, event.id]))
    const body = JSON.stringify({ eventId: id, name: HOSTED_EVENT_NAME, timestamp: event.timestamp, data: { ...publicBinding(binding), event_id: event.id }, cursor: null })
    let status = null
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await wait(1000 * 2 ** (attempt - 1))
      const current = await fleetStore.getHostedEventSubscription(subscription.id)
      if (!await allowed(binding) || !current || current.binding_key !== binding.key || current.expires_at <= now() || !await fleetStore.isUnreadPending(event.id, binding.recipientId)) return { accepted: false, reason: 'inactive-or-read' }
      let response
      try {
        response = await post(current.url, { origins: config.callbackOrigins, headers: webhookHeaders(current, id, body, now()), body, signal: AbortSignal.timeout(10000), readResponseBody: false })
      } catch (error) {
        if (error.code === 'CALLBACK_DESTINATION_FORBIDDEN') return { accepted: false, reason: 'callback-destination-forbidden' }
        status = null
        continue
      }
      status = response.status
      if (status >= 200 && status < 300) {
        // The callback just proved itself by taking a real notification, so
        // the grant starts again. Without this a busy recipient still loses
        // its route on the hour, and the only actor that can re-subscribe is
        // the one that can no longer be reached.
        await extendGrant(binding, current)
        return { accepted: true, status, eventId: id }
      }
      if (status === 410) {
        try {
          await mutate(binding.key, async () => {
            const latest = await fleetStore.getHostedEventSubscription(current.id)
            // A response for an old callback must not delete a concurrent renewal.
            if (JSON.stringify(latest) === JSON.stringify(current)) await fleetStore.removeHostedEventSubscription(current.id, binding.key)
          })
        } catch { return { accepted: false, status, reason: 'subscription-removal-failed' } }
      }
      if (status !== 429 && status < 500) break
    }
    return { accepted: false, status, reason: 'callback-not-accepted' }
  }
  // Put a proved callback back to a full grant. It writes only expires_at, and
  // only onto the row it read inside the same serialized section, so a
  // concurrent unsubscribe or a changed destination is never resurrected.
  async function extendGrant(binding, row) {
    await mutate(binding.key, async () => {
      const latest = await fleetStore.getHostedEventSubscription(row.id)
      if (!latest || latest.binding_key !== binding.key || latest.url !== row.url || latest.secret !== row.secret) return
      if (!await isCurrentCallback(binding, latest)) return
      if (latest.expires_at >= now() + GRANT_MS) return
      await fleetStore.putHostedEventSubscription({ ...latest, expires_at: now() + GRANT_MS })
    })
  }

  // Is this still the recipient's one callback? An expired row is not active,
  // so subscribe will accept a different destination beside it, and renewing
  // the old one would leave two live callbacks where the contract allows one.
  // This has to be asked INSIDE the binding's serialized section and after any
  // network round trip, because a replacement can land while a challenge is in
  // flight -- a snapshot taken before it is already stale
  // (pic-route-reviewer, 9992889). subscribe mutates under the same key, so
  // the two cannot interleave. A tie is ambiguous and nothing is renewed.
  async function isCurrentCallback(binding, row) {
    const rows = await fleetStore.listHostedEventSubscriptions(binding.recipientId, binding.key)
    const furthest = rows.reduce((best, value) => (!best || value.expires_at > best.expires_at ? value : best), null)
    if (!furthest || rows.filter(value => value.expires_at === furthest.expires_at).length > 1) return false
    return furthest.id === row.id
  }

  // Rebuild the owner-label bindings this server already registered. The
  // subscriptions themselves are durable, but the in-memory binding that finds
  // them was built from configured entries alone, so after a restart an
  // enrolled recipient was not even recognized as hosted until its own
  // conversation came back and re-enrolled -- and a conversation that is only
  // reachable through that route cannot come back. Every value here is read
  // from hosted_owner_labels; nothing is derived from a hash that was not
  // stored, and no callback or selector is guessed.
  async function rehydrate() {
    if (!labelTemplate || !enrollment?.enabled) return { restored: 0 }
    let restored = 0
    for (const label of await fleetStore.listHostedOwnerLabels(config.namespace)) {
      if (bindings.has(label.recipientId)) continue
      if (label.owner !== labelTemplate.openaiCloud?.owner) continue
      // The same template equivalence resolveHostedOwnerLabel enforces. A label
      // enrolled under an older template is refused there, and restoring it
      // here would hand that conversation today's scope instead -- enrollment
      // would refuse the member that a restart silently readmits.
      if (!isDeepStrictEqual(label.template, labelTemplate)) continue
      const labelDigest = ownerLabelDigest(config.namespace, label.owner, label.selectorHash)
      if (ownerLabelRecipientId(config.namespace, label.owner, label.selectorHash) !== label.recipientId) continue
      bindings.set(label.recipientId, ownerLabelBinding(label.recipientId, `owner-label-${labelDigest}`, label.selectorHash, label.accountHash))
      restored++
    }
    return { restored }
  }

  // Re-prove callbacks whose grant is running out, with the same challenge
  // subscribe uses. A callback that answers keeps its route; one that does not
  // loses it. This does not extend trust -- it re-earns it -- and it is the
  // only way a recipient that is reachable ONLY through its callback keeps a
  // route at all, since renewing requires running and running requires being
  // notified.
  async function reproveExpiringCallbacks() {
    if (!config.callbackOrigins.length) return { proved: 0, dropped: 0, skipped: 0 }
    let proved = 0, dropped = 0, skipped = 0
    const stored = await fleetStore.listAllHostedEventSubscriptions()
    for (const row of stored) {
      const binding = bindings.get(row.recipient_id)
      if (!binding || binding.key !== row.binding_key || !await allowed(binding)) { skipped++; continue }
      // A cheap skip for a destination that was already superseded when the
      // sweep started, so no challenge is spent on it. It is NOT the guard --
      // isCurrentCallback asks again after the challenge, under the lock.
      const siblings = stored.filter(other => other.binding_key === row.binding_key && other.id !== row.id)
      if (siblings.some(other => other.expires_at >= row.expires_at)) { skipped++; continue }
      if (row.expires_at > now() + REFRESH_LEAD_MS) { skipped++; continue }
      try {
        await proveCallback(row)
      } catch (error) {
        await mutate(binding.key, async () => {
          const latest = await fleetStore.getHostedEventSubscription(row.id)
          if (JSON.stringify(latest) === JSON.stringify(row)) await fleetStore.removeHostedEventSubscription(row.id, binding.key)
        })
        dropped++
        log?.info?.(`[hosted-events] dropped callback for ${row.recipient_id}: ${error.data?.reason || error.message}`)
        continue
      }
      let renewed = false
      await mutate(binding.key, async () => {
        const latest = await fleetStore.getHostedEventSubscription(row.id)
        if (!latest || latest.binding_key !== binding.key || latest.url !== row.url || latest.secret !== row.secret) return
        // Asked again here, after the challenge: a replacement can be
        // subscribed while that round trip is in flight.
        if (!await isCurrentCallback(binding, latest)) return
        await fleetStore.putHostedEventSubscription({ ...latest, expires_at: now() + GRANT_MS, verified_until: now() + 300000 })
        renewed = true
      })
      if (!renewed) { skipped++; continue }
      proved++
      log?.info?.(`[hosted-events] re-proved callback for ${row.recipient_id}, grant runs to ${new Date(now() + GRANT_MS).toISOString()}`)
    }
    return { proved, dropped, skipped }
  }

  let renewalTimer = null
  function startRenewalSweep(intervalMs = REFRESH_LEAD_MS / 2) {
    if (renewalTimer) return
    renewalTimer = setInterval(() => {
      reproveExpiringCallbacks().catch(error => log?.warn?.(`[hosted-events] renewal sweep failed: ${error?.message || error}`))
    }, intervalMs)
    renewalTimer.unref?.()
  }
  function stopRenewalSweep() {
    if (renewalTimer) clearInterval(renewalTimer)
    renewalTimer = null
  }

  async function notify(recipientId, source = {}) {
    const binding = bindings.get(recipientId)
    if (!binding) return { ok: false, delivered: false, reason: 'not-a-hosted-recipient' }
    if (binding.claudeCloud) return await allowed(binding) ? await notifyCloud(binding, source) : { ok: false, delivered: false, reason: 'recipient-not-allowed' }
    const ids = [...new Set(source.sourceEventIds || [source.sourceEventId])].filter(Number.isSafeInteger)
    const subscriptions = await active(binding)
    if (!ids.length || !subscriptions.length) return { ok: false, delivered: false, reason: 'no-active-hosted-subscription-or-event' }
    const deliveries = []
    for (const eventId of ids) {
      const event = await fleetStore.getEventById(eventId)
      if (!event || !await fleetStore.isUnreadPending(eventId, recipientId)) continue
      for (const subscription of subscriptions) {
        const key = `${subscription.id}:${eventId}`
        if (!inflight.has(key)) inflight.set(key, deliver(binding, subscription, event).finally(() => inflight.delete(key)))
        deliveries.push(await inflight.get(key))
      }
    }
    return { ok: deliveries.length > 0 && deliveries.every(item => item.accepted), delivered: false, channel: 'mcp-events', status: 'callback-receipt-only', reason: deliveries.find(item => !item.accepted)?.reason || null, deliveries }
  }
  // A ChatGPT conversation is woken only through an event subscription, and only
  // the conversation itself can create one (docs/cloud-fleet-workers.md, "dot /
  // ChatGPT connector", steps 3 and 4). Until it has, every tool result says so.
  async function withSubscriptionNotice(binding, result) {
    if (!binding.openaiCloud || !Array.isArray(result?.content) || (await active(binding)).length) return result
    if (!config.callbackOrigins.length) return result
    return { ...result, content: [...result.content, { type: 'text', text: subscriptionSetupNotice(binding.recipientId) }] }
  }
  async function toolResultWithoutOutput(binding, name, args, context) {
    return withSubscriptionNotice(binding, await toolResultBody(binding, name, args, context))
  }
  async function toolResultBody(binding, name, args, { fingerprint } = {}) {
    const value = await tool(binding, name, args)
    if (name === 'hosted_binding') {
      if (binding.ownerControlledLabel) {
        value.identity_trust = 'unverified-owner-controlled-label'
        value.selector_fingerprint = binding.openaiCloud.sessionHash
        if (binding.accountHash) value.account_fingerprint = binding.accountHash
      } else {
        if (fingerprint) value.conversation_fingerprint = fingerprint
        if (binding.openaiCloud) value.configured_conversation_fingerprint = binding.openaiCloud.sessionHash
      }
    }
    if (['ref', 'view'].includes(name) || (name === 'document_search' && value.isError === true)) return value
    if (name === 'attachment') {
      const { bytes, ...described } = value
      return { content: [{ type: 'text', text: JSON.stringify(described) }, { type: 'resource', resource: { uri: `tlda-attachment:${value.event_id}/${value.attachment_id}`, mimeType: value.mimeType, blob: bytes.toString('base64') } }], structuredContent: described, isError: false }
    }
    const images = name === 'inbox' && documents ? await documents.inboxImages(binding, value.messages, { active: () => allowed(binding) }) : []
    return { content: [{ type: 'text', text: JSON.stringify(value) }, ...images], structuredContent: value, isError: false }
  }
  const outputHandler = withToolOutput(request => toolResultWithoutOutput(request.binding,
    request.params.name, request.params.arguments, request.context), { hosted: true })
  const toolResult = (binding, name, args, context) => outputHandler({ binding, context, params: { name, arguments: args } })
  return { authenticate, authenticateOwner, resolveRequest, configured: id => bindings.has(id), hasRoute: async id => bindings.has(id) && (bindings.get(id).claudeCloud ? await allowed(bindings.get(id)) : (await active(bindings.get(id))).length > 0), subscribe, unsubscribe, tool, toolResult, rehydrate, reproveExpiringCallbacks, startRenewalSweep, stopRenewalSweep,
    tools: binding => [...HOSTED_TOOLS.filter(tool => tool.name !== 'reply' || !binding.fleetChat), ...(binding.claudeCloud ? [TURN_TOOL] : []), ...messaging.tools(binding), ...fleetReader.tools(binding), ...(documents?.tools(binding) || [])].map(withOutputOption), notify, publicBinding }
}
