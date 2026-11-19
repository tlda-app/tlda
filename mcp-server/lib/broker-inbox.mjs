// This MCP's agent notifications from the broker (docs/messaging-broker.md).
// It binds the two durable consumers the server created for the agent -- urgent
// and ordinary, consumed separately so a stop is never queued behind other
// mail -- and hands each notification to the harness. One is acknowledged only
// once the harness accepts it. Native queue acceptance is not proof of agent
// receipt. One it could not surface is handed back for a later redelivery.
// The mail itself is in fleet.db and is read with inbox(); the server writes
// the notice text.
//
// The NATS client is loaded only when a server offers /nats.
import { NOTIFY_CLASSES, NOTIFY_STREAM, notifyDurable } from '../../shared/fleet-notify-subjects.mjs'
import { brokerWebSocketFactory } from '../../shared/broker-websocket.mjs'
import { channelErrorFacts } from './channel-diagnostics.mjs'

export const REDELIVER_AFTER_FAILURE_MS = 30_000
export const BIND_RETRY_MS = 30_000
// A notice shown before the harness is known to be listening is handed back
// and shown again after each of these, then acknowledged.
export const UNHEARD_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 240_000]
// How soon a notice the harness asked to hold is offered again. A hold is the
// harness waiting for the person typing in its terminal to finish
// (fleet-tools.mjs, waitingForTypist), not a failure: it is handed back to the
// broker rather than kept here, because a notice kept past the consumer's
// ack_wait would be delivered a second time.
export const HOLD_RECHECK_MS = 1_000

async function loadNatsClient() {
  const [{ wsconnect }, { jetstream }] = await Promise.all([import('@nats-io/nats-core'), import('@nats-io/jetstream')])
  return { wsconnect, jetstream }
}

export function brokerSocketUrl(fleetWsServer, token) {
  const url = new URL('/nats', fleetWsServer)
  if (token) url.searchParams.set('token', token)
  return url.toString()
}

// A notification this consumer should never have been given, or cannot read, is
// terminated rather than redelivered forever.
export function isNotificationFor(payload, agentId) {
  return !!payload && typeof payload === 'object' && payload.recipient === agentId && typeof payload.text === 'string' && payload.text.length > 0
}

export function createBrokerInbox({
  url,
  agentId,
  surface,
  log = () => {},
  diagnostic = () => {},
  loadClient = loadNatsClient,
  bindRetryMs = BIND_RETRY_MS,
  redeliverAfterFailureMs = REDELIVER_AFTER_FAILURE_MS,
  // Whether a notice shown now is known to reach a listener. A Claude's channel
  // handler may register after the MCP shows a notice, and the notice is then
  // gone with no error; its first tool call is the proof it listens.
  heard = () => true,
  unheardRetryDelaysMs = UNHEARD_RETRY_DELAYS_MS,
  // How many failed showings before a notification is given up on and
  // terminated, and what to record when that happens. Unbounded by default.
  maxFailedDeliveries = Infinity,
  gaveUp = () => {},
  holdRecheckMs = HOLD_RECHECK_MS,
}) {
  let nc = null
  let stopped = false
  const iterators = new Set()
  // Retry observations, not a second message queue. Ordinary notifications
  // retain only the latest notice per subject on the broker. A new sequence
  // resets its attempts but inherits an outstanding terminal write. Control
  // notices each keep their own state.
  const deliveryState = new Map()
  const redacted = url.replace(/token=[^&]+/, 'token=***')

  async function observeConsumer(messages, detail) {
    if (!messages.status) return
    let missingHeartbeat = false
    let lastError = null
    try {
      for await (const status of await messages.status()) {
        if (status.type === 'heartbeats_missed') {
          if (!missingHeartbeat) diagnostic('consumer.heartbeats-missed', detail)
          missingHeartbeat = true
        } else if (status.type === 'heartbeat') {
          if (missingHeartbeat) diagnostic('consumer.heartbeat-recovered', detail)
          missingHeartbeat = false
          lastError = null
        } else if (['consumer_not_found', 'consumer_deleted', 'stream_not_found', 'no_responders', 'exceeded_limits', 'reset'].includes(status.type)) {
          const facts = { ...detail, ...channelErrorFacts(status.error || { message: status.description || status.type, status: status.code }) }
          const signature = JSON.stringify([status.type, facts])
          if (signature !== lastError) diagnostic(`consumer.${status.type}`, facts)
          lastError = signature
        }
      }
    } catch (error) {
      diagnostic('consumer.status-error', { ...detail, ...channelErrorFacts(error) })
    }
  }

  async function observeConnection(connection) {
    if (!connection.status) return
    let last = null
    try {
      for await (const status of connection.status()) {
        if (!['disconnect', 'reconnect', 'reconnecting', 'error', 'staleConnection'].includes(status.type)) continue
        const facts = status.error ? channelErrorFacts(status.error) : {}
        const signature = JSON.stringify([status.type, facts])
        if (signature !== last) diagnostic(`broker.${status.type}`, facts)
        last = signature
      }
    } catch (error) {
      diagnostic('broker.status-error', channelErrorFacts(error))
    }
  }

  async function handle(m, ackWaitMs) {
    let payload = null
    try { payload = m.json() } catch { payload = null }
    if (!isNotificationFor(payload, agentId)) {
      log(`[broker-inbox] dropped a notification not addressed to ${agentId} or unreadable (subject ${m.subject}, seq ${m.seq})`)
      m.term()
      return
    }
    let surfaced = false
    let failure = 'the harness declined it'
    const key = m.subject.endsWith('.msg') ? m.subject : `${m.subject}\0${m.seq}`
    let state = deliveryState.get(key)
    if (!state || state.seq !== m.seq) {
      state = { seq: m.seq, heldSinceMs: null, failures: 0, write: state?.write || {} }
      deliveryState.set(key, state)
    }
    let renewal
    try {
      // Submission can outlast ack_wait. Keep only the delivery being
      // handled alive; holds return it to the broker below instead.
      m.working()
      renewal = setInterval(() => {
        if (stopped) { clearInterval(renewal); return }
        try { m.working() }
        catch (error) { log(`[broker-inbox] could not renew notification: ${error.message}`) }
      }, Math.max(1, Math.floor(ackWaitMs / 3)))
      renewal.unref?.()
      surfaced = await surface(payload, state, m.info)
      if (surfaced === 'hold') {
        state.heldSinceMs ??= Date.now()
        try { m.nak(holdRecheckMs) } catch (error) { if (!stopped) log(`[broker-inbox] could not hand back a held notification (subject ${m.subject}): ${error.message}`) }
        return
      }
    } catch (error) {
      failure = error.message
      log(`[broker-inbox] could not show a notification (subject ${m.subject}): ${error.message}; redelivery in ${redeliverAfterFailureMs}ms`)
    } finally {
      clearInterval(renewal)
    }
    // Broker deliveryCount includes intentional holds. Only an actual failed
    // showing consumes the harness's failure budget in this MCP process.
    const attempts = surfaced ? state.failures : ++state.failures
    if (!surfaced && attempts >= maxFailedDeliveries) {
      if (deliveryState.get(key) === state) deliveryState.delete(key)
      log(`[broker-inbox] gave up on a notification (subject ${m.subject}) after ${attempts} failed showings: ${failure}`)
      try { gaveUp({ text: payload.text, attempts, error: failure }) } catch (error) { log(`[broker-inbox] could not record an undelivered notification: ${error.message}`) }
      try { m.term() } catch (error) { if (!stopped) log(`[broker-inbox] could not terminate a notification (subject ${m.subject}): ${error.message}`) }
      return
    }
    // After stop() the connection is closed and the broker will redeliver
    // whatever was not acknowledged; there is nothing to report.
    if (surfaced && !heard()) {
      const attempt = m.info?.deliveryCount || 1
      if (attempt <= unheardRetryDelaysMs.length) {
        const delayMs = unheardRetryDelaysMs[attempt - 1]
        log(`[broker-inbox] showed a notification (subject ${m.subject}) before any tool call; showing it again in ${Math.round(delayMs / 1000)}s (attempt ${attempt})`)
        try { m.nak(delayMs) } catch (error) { if (!stopped) log(`[broker-inbox] could not hand back a notification (subject ${m.subject}): ${error.message}`) }
        return
      }
      log(`[broker-inbox] showed a notification (subject ${m.subject}) ${attempt} times and no tool was called; not showing it again`)
    }
    if (surfaced && deliveryState.get(key) === state) deliveryState.delete(key)
    try {
      if (surfaced) m.ack()
      else m.nak(redeliverAfterFailureMs)
    } catch (error) {
      if (!stopped) log(`[broker-inbox] could not ${surfaced ? 'acknowledge' : 'hand back'} a notification (subject ${m.subject}): ${error.message}`)
    }
  }

  async function consumeLoop(js, cls) {
    const durable = notifyDurable(agentId, cls)
    const detail = { stream: NOTIFY_STREAM[cls], consumer: durable }
    diagnostic('consumer.binding', detail)
    let lastError = null
    let lastDiagnosticError = null
    while (!stopped) {
      try {
        const consumer = await js.consumers.get(NOTIFY_STREAM[cls], durable)
        const ackWaitMs = Number((await consumer.info(true)).config.ack_wait) / 1e6
        if (!Number.isFinite(ackWaitMs) || ackWaitMs <= 0) throw new Error('notification consumer has no positive ack_wait')
        // Callback delivery keeps pulls and progress moving during a slow
        // surface. Other terminal notices encounter the existing pane lock
        // and return to the broker instead of expiring in a local iterator.
        const messages = await consumer.consume({ max_messages: 16, callback: m => {
          if (!stopped) void handle(m, ackWaitMs).catch(error => log(`[broker-inbox] handling notification failed: ${error.message}`))
        } })
        iterators.add(messages)
        diagnostic('consumer.bound', detail)
        void observeConsumer(messages, detail)
        lastError = null
        lastDiagnosticError = null
        try {
          const error = await messages.closed()
          diagnostic('consumer.stopped', { ...detail, ...(error ? channelErrorFacts(error) : {}) })
          if (error) throw error
        } finally {
          messages.stop()
          iterators.delete(messages)
        }
      } catch (error) {
        if (stopped) return
        // The server creates the consumer before the first notification to this
        // agent, so "not found" is ordinary until then. Say each new reason once.
        if (error.message !== lastError) log(`[broker-inbox] ${durable}: ${error.message}; retrying every ${bindRetryMs}ms`)
        const facts = channelErrorFacts(error)
        const signature = JSON.stringify(facts)
        if (signature !== lastDiagnosticError) diagnostic('consumer.bind-error', { ...detail, ...facts, retry_ms: bindRetryMs })
        lastDiagnosticError = signature
        lastError = error.message
      }
      if (!stopped) await new Promise(resolve => setTimeout(resolve, bindRetryMs).unref?.())
    }
  }

  return {
    /**
     * Resolves once connected. Until then it keeps trying, saying each new
     * reason once (refused, TLS, 401 from /nats): an MCP that gave up here
     * would not be notified again until its channel happened to reopen.
     */
    async start() {
      diagnostic('broker.connecting')
      const { wsconnect, jetstream } = await loadClient()
      let lastError = null
      let lastDiagnosticError = null
      for (let attempt = 1; ; attempt++) {
        if (stopped) return
        try {
          nc = await wsconnect({ servers: url, name: `tlda-mcp ${agentId}`, maxReconnectAttempts: -1, reconnectTimeWait: 2000, wsFactory: brokerWebSocketFactory })
          break
        } catch (error) {
          const delayMs = Math.min(1000 * 2 ** Math.min(attempt - 1, 5), 30_000)
          if (error.message !== lastError) log(`[broker-inbox] cannot reach ${redacted} (attempt ${attempt}): ${error.message}; retrying every ${Math.round(delayMs / 1000)}s up to 30s`)
          const facts = channelErrorFacts(error)
          const signature = JSON.stringify(facts)
          if (signature !== lastDiagnosticError) diagnostic('broker.connect-error', { ...facts, retry_ms: delayMs })
          lastDiagnosticError = signature
          lastError = error.message
          await new Promise(resolve => setTimeout(resolve, delayMs).unref?.())
        }
      }
      if (stopped) { await nc.close(); return }
      log(`[broker-inbox] consuming ${agentId} from ${redacted}`)
      diagnostic('broker.connected')
      void observeConnection(nc)
      if (nc.closed) void nc.closed().then(error => diagnostic('broker.closed', error ? channelErrorFacts(error) : {}))
      const js = jetstream(nc)
      for (const cls of NOTIFY_CLASSES) void consumeLoop(js, cls)
    },
    // Does not wait for a message the harness is still holding: a stuck
    // surface must not hold up shutdown, and that message, unacknowledged, is
    // delivered again to the next consumer.
    async stop() {
      if (!stopped) diagnostic('broker.stopping')
      stopped = true
      for (const it of iterators) it.stop()
      if (nc) await nc.close().catch(() => {})
    },
  }
}
