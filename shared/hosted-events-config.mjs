import { createHash } from 'node:crypto'
import { parseFilter } from './fleet-labels.mjs'

// An owner label's digest, from which both its recipient id
// (fleet:chatgpt-<first 24>) and its route key (owner-label-<digest>) come.
// One formula for the hosted service and the fleet store, so a label the store
// derives is the label the service rebuilds.
export const ownerLabelDigest = (namespace, owner, selector) =>
  createHash('sha256').update(JSON.stringify([namespace, owner, selector])).digest('hex')
export const ownerLabelRecipientId = (namespace, owner, selector) => `fleet:chatgpt-${ownerLabelDigest(namespace, owner, selector).slice(0, 24)}`

export const hostedBindingOwner = binding => binding.claudeCloud ? `claude:${binding.claudeCloud.accountContext}`
  : binding.openaiCloud ? `openai:${binding.openaiCloud.owner}` : `binding:${binding.recipientId}`

// Deployment-owned routes. Event content can never choose a hosted thread.
export function validateHostedEventsConfig(config) {
  if (config === undefined) return null
  const record = value => value && typeof value === 'object' && !Array.isArray(value)
  const exact = (value, keys, name) => {
    if (!record(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`hostedEvents: invalid ${name}`)
  }
  exact(config, ['namespace', 'callbackOrigins', 'bindings', 'ownerLabelEnrollment'], 'configuration')
  if (typeof config.namespace !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(config.namespace)) throw new Error('hostedEvents.namespace must be a stable deployment identifier')
  // An explicitly empty list permits authenticated discovery before the
  // platform supplies a callback. It authorizes no subscription or delivery.
  if (!Array.isArray(config.callbackOrigins)) throw new Error('hostedEvents.callbackOrigins must be an explicit array of HTTPS origins (empty disables callbacks)')
  for (const origin of config.callbackOrigins) {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw new Error('hostedEvents.callbackOrigins must contain exact HTTPS origins')
  }
  if (!Array.isArray(config.bindings) || !config.bindings.length) throw new Error('hostedEvents.bindings must contain at least one explicit route')
  const recipients = new Set(), tokens = new Map(), threads = new Set(), conversations = new Set()
  for (const binding of config.bindings) {
    exact(binding, ['recipientId', 'hostedThreadId', 'tokenEnv', 'documentRead', 'fleetRead', 'fleetChat', 'claudeCloud', 'openaiCloud'], 'binding')
    if (binding.openaiCloud !== undefined) {
      exact(binding.openaiCloud, ['owner', 'sessionHash'], 'openaiCloud route')
      if (binding.claudeCloud !== undefined) throw new Error('hostedEvents binding cannot combine Claude and OpenAI owners')
      if (typeof binding.openaiCloud.owner !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(binding.openaiCloud.owner)) throw new Error('hostedEvents openaiCloud.owner requires an explicit connection owner')
      if (typeof binding.openaiCloud.sessionHash !== 'string' || !/^[a-f0-9]{64}$/.test(binding.openaiCloud.sessionHash)) throw new Error('hostedEvents openaiCloud.sessionHash requires a full SHA-256 conversation fingerprint')
      const conversation = JSON.stringify([binding.openaiCloud.owner, binding.openaiCloud.sessionHash])
      if (conversations.has(conversation)) throw new Error('hostedEvents OpenAI conversations must be distinct within one owner')
      conversations.add(conversation)
    }
    if (binding.fleetChat !== undefined && binding.fleetChat !== false) {
      exact(binding.fleetChat, ['mode', 'to'], 'fleetChat scope')
      if (!['local', 'scoped'].includes(binding.fleetChat.mode)) throw new Error('hostedEvents fleetChat mode must be local or scoped')
      if (binding.fleetChat.mode === 'scoped' && (typeof binding.fleetChat.to !== 'string' || !binding.fleetChat.to.trim())) throw new Error('hostedEvents scoped fleetChat requires an approved destination expression')
      if (binding.fleetChat.mode === 'scoped') {
        try { if (!parseFilter(binding.fleetChat.to)) throw new Error('empty') } catch { throw new Error('hostedEvents fleetChat requires a valid destination expression') }
      }
      if (binding.fleetChat.mode === 'local' && binding.fleetChat.to !== undefined) throw new Error('hostedEvents local fleetChat does not accept a destination override')
    }
    if (binding.claudeCloud !== undefined) {
      // A Claude cloud session is woken by queueing into it; its thread is the
      // session itself. Only the continuing-conversation route is wired.
      exact(binding.claudeCloud, ['mode', 'accountContext'], 'claudeCloud route')
      if (binding.claudeCloud.mode !== 'cli') throw new Error('hostedEvents binding claudeCloud.mode must be "cli"; routine dispatch is not wired')
      if (typeof binding.claudeCloud.accountContext !== 'string' || !binding.claudeCloud.accountContext.startsWith('/')) throw new Error('hostedEvents binding claudeCloud.accountContext must be the absolute path of a Claude Code config directory logged in as the session owner')
      if (!/^(?:session|cse)_[A-Za-z0-9]+$/.test(binding.hostedThreadId)) throw new Error('hostedEvents binding with claudeCloud needs hostedThreadId set to the cloud session id (session_…)')
    }
    if (binding.documentRead !== undefined && typeof binding.documentRead !== 'boolean') throw new Error('hostedEvents binding documentRead must be a boolean')
    if (binding.fleetRead !== undefined && typeof binding.fleetRead !== 'boolean') throw new Error('hostedEvents binding fleetRead must be a boolean')
    if (typeof binding.recipientId !== 'string' || !/^fleet:[\w-]+$/.test(binding.recipientId)) throw new Error('hostedEvents binding requires a canonical fleet recipientId')
    if (/^fleet:chatgpt-[a-f0-9]{24}$/.test(binding.recipientId)) throw new Error('hostedEvents explicit bindings cannot use reserved owner-label recipient IDs')
    if (typeof binding.hostedThreadId !== 'string' || !binding.hostedThreadId.trim() || binding.hostedThreadId.length > 200) throw new Error('hostedEvents binding requires the actual hostedThreadId')
    if (typeof binding.tokenEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(binding.tokenEnv)) throw new Error('hostedEvents binding requires a tokenEnv name, never a token value')
    // Sharing grants the credential authority over every configured owner member.
    const owner = hostedBindingOwner(binding)
    if (recipients.has(binding.recipientId) || threads.has(binding.hostedThreadId)) throw new Error('hostedEvents bindings must have distinct recipients and hosted threads')
    if (tokens.has(binding.tokenEnv) && tokens.get(binding.tokenEnv) !== owner) throw new Error('hostedEvents token variables may be shared only within one explicit cloud owner')
    recipients.add(binding.recipientId); tokens.set(binding.tokenEnv, owner); threads.add(binding.hostedThreadId)
  }
  if (config.ownerLabelEnrollment !== undefined) {
    exact(config.ownerLabelEnrollment, ['enabled', 'templateRecipientId', 'maxMembers'], 'owner label enrollment')
    const policy = config.ownerLabelEnrollment
    if (typeof policy.enabled !== 'boolean') throw new Error('ownerLabelEnrollment.enabled must be boolean')
    const template = config.bindings.find(row => row.recipientId === policy.templateRecipientId)
    if (!template?.openaiCloud) throw new Error('ownerLabelEnrollment requires an existing OpenAI template binding')
    if (policy.maxMembers !== undefined && (!Number.isInteger(policy.maxMembers) || policy.maxMembers < 1 || policy.maxMembers > 10000)) throw new Error('ownerLabelEnrollment.maxMembers must be 1..10000 (default 50)')
  }
  return config
}
