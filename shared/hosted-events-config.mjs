import { parseFilter } from './fleet-labels.mjs'

// Deployment-owned routes. Event content can never choose a hosted thread.
export function validateHostedEventsConfig(config) {
  if (config === undefined) return null
  const record = value => value && typeof value === 'object' && !Array.isArray(value)
  const exact = (value, keys, name) => {
    if (!record(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`hostedEvents: invalid ${name}`)
  }
  exact(config, ['namespace', 'callbackOrigins', 'bindings'], 'configuration')
  if (typeof config.namespace !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(config.namespace)) throw new Error('hostedEvents.namespace must be a stable deployment identifier')
  // An explicitly empty list permits authenticated discovery before the
  // platform supplies a callback. It authorizes no subscription or delivery.
  if (!Array.isArray(config.callbackOrigins)) throw new Error('hostedEvents.callbackOrigins must be an explicit array of HTTPS origins (empty disables callbacks)')
  for (const origin of config.callbackOrigins) {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw new Error('hostedEvents.callbackOrigins must contain exact HTTPS origins')
  }
  if (!Array.isArray(config.bindings) || !config.bindings.length) throw new Error('hostedEvents.bindings must contain at least one explicit route')
  const recipients = new Set(), tokens = new Map(), threads = new Set()
  for (const binding of config.bindings) {
    exact(binding, ['recipientId', 'hostedThreadId', 'tokenEnv', 'documentRead', 'fleetRead', 'fleetChat', 'claudeCloud'], 'binding')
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
    if (typeof binding.hostedThreadId !== 'string' || !binding.hostedThreadId.trim() || binding.hostedThreadId.length > 200) throw new Error('hostedEvents binding requires the actual hostedThreadId')
    if (typeof binding.tokenEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(binding.tokenEnv)) throw new Error('hostedEvents binding requires a tokenEnv name, never a token value')
    // One Claude owner's environment can serve several explicitly bound sessions.
    const owner = binding.claudeCloud ? `claude:${binding.claudeCloud.accountContext}` : `binding:${binding.recipientId}`
    if (recipients.has(binding.recipientId) || threads.has(binding.hostedThreadId)) throw new Error('hostedEvents bindings must have distinct recipients and hosted threads')
    if (tokens.has(binding.tokenEnv) && tokens.get(binding.tokenEnv) !== owner) throw new Error('hostedEvents token variables may be shared only by one owner\'s Claude cloud sessions')
    recipients.add(binding.recipientId); tokens.set(binding.tokenEnv, owner); threads.add(binding.hostedThreadId)
  }
  return config
}
