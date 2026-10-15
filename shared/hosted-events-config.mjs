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
  const recipients = new Set(), tokens = new Set(), threads = new Set()
  for (const binding of config.bindings) {
    exact(binding, ['recipientId', 'hostedThreadId', 'tokenEnv', 'documentProjects', 'documentCollections'], 'binding')
    for (const key of ['documentProjects', 'documentCollections']) {
      if (binding[key] !== undefined && (!Array.isArray(binding[key]) || binding[key].some(name => typeof name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(name)))) {
        throw new Error(`hostedEvents binding ${key} must be an explicit array of project names`)
      }
    }
    if (typeof binding.recipientId !== 'string' || !/^fleet:[\w-]+$/.test(binding.recipientId)) throw new Error('hostedEvents binding requires a canonical fleet recipientId')
    if (typeof binding.hostedThreadId !== 'string' || !binding.hostedThreadId.trim() || binding.hostedThreadId.length > 200) throw new Error('hostedEvents binding requires the actual hostedThreadId')
    if (typeof binding.tokenEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(binding.tokenEnv)) throw new Error('hostedEvents binding requires a tokenEnv name, never a token value')
    if (recipients.has(binding.recipientId) || tokens.has(binding.tokenEnv) || threads.has(binding.hostedThreadId)) throw new Error('hostedEvents bindings must have distinct recipients, token variables, and hosted threads')
    recipients.add(binding.recipientId); tokens.add(binding.tokenEnv); threads.add(binding.hostedThreadId)
  }
  return config
}
