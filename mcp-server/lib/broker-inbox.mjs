// This MCP's agent notifications from the broker (docs/messaging-broker.md).
// It binds the two durable consumers the server created for the agent -- urgent
// and ordinary, consumed separately so a stop is never queued behind other
// mail -- and hands each notification to the harness. One is acknowledged only
// once the harness has it; that acknowledgment is "delivered". One it could not
// show is handed back for a later redelivery. The mail itself is in fleet.db and
// is read with inbox(); the server writes the notice text.
//
// The NATS client is loaded only when a server offers /nats.
import { NOTIFY_CLASSES, NOTIFY_STREAM, notifyDurable } from '../../shared/fleet-notify-subjects.mjs'
import { brokerWebSocketFactory } from '../../shared/broker-websocket.mjs'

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
  // When each notice now on hold was first held, by subject and stream
  // sequence (urgent and ordinary are separate streams), so the harness can
  // bound the hold. Removed when the notice is settled.
  const heldSince = new Map()
  const redacted = url.replace(/token=[^&]+/, 'token=***')

  async function handle(m) {
    let payload = null
    try { payload = m.json() } catch { payload = null }
    if (!isNotificationFor(payload, agentId)) {
      log(`[broker-inbox] dropped a notification not addressed to ${agentId} or unreadable (subject ${m.subject}, seq ${m.seq})`)
      m.term()
      return
    }
    let surfaced = false
    let failure = 'the harness declined it'
    const seq = `${m.subject}\0${m.seq}`
    try {
      surfaced = await surface(payload, { heldSinceMs: heldSince.get(seq) ?? null })
      if (surfaced === 'hold') {
        if (!heldSince.has(seq)) heldSince.set(seq, Date.now())
        try { m.nak(holdRecheckMs) } catch (error) { if (!stopped) log(`[broker-inbox] could not hand back a held notification (subject ${m.subject}): ${error.message}`) }
        return
      }
    } catch (error) {
      failure = error.message
      log(`[broker-inbox] could not show a notification (subject ${m.subject}): ${error.message}; redelivery in ${redeliverAfterFailureMs}ms`)
    }
    heldSince.delete(seq)
    const attempts = m.info?.deliveryCount || 1
    if (!surfaced && attempts >= maxFailedDeliveries) {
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
    try {
      if (surfaced) m.ack()
      else m.nak(redeliverAfterFailureMs)
    } catch (error) {
      if (!stopped) log(`[broker-inbox] could not ${surfaced ? 'acknowledge' : 'hand back'} a notification (subject ${m.subject}): ${error.message}`)
    }
  }

  async function consumeLoop(js, cls) {
    const durable = notifyDurable(agentId, cls)
    let lastError = null
    while (!stopped) {
      try {
        const consumer = await js.consumers.get(NOTIFY_STREAM[cls], durable)
        const messages = await consumer.consume({ max_messages: 16 })
        iterators.add(messages)
        lastError = null
        try {
          for await (const m of messages) await handle(m)
        } finally {
          iterators.delete(messages)
        }
      } catch (error) {
        if (stopped) return
        // The server creates the consumer before the first notification to this
        // agent, so "not found" is ordinary until then. Say each new reason once.
        if (error.message !== lastError) log(`[broker-inbox] ${durable}: ${error.message}; retrying every ${bindRetryMs}ms`)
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
      const { wsconnect, jetstream } = await loadClient()
      let lastError = null
      for (let attempt = 1; ; attempt++) {
        if (stopped) return
        try {
          nc = await wsconnect({ servers: url, name: `tlda-mcp ${agentId}`, maxReconnectAttempts: -1, reconnectTimeWait: 2000, wsFactory: brokerWebSocketFactory })
          break
        } catch (error) {
          const delayMs = Math.min(1000 * 2 ** Math.min(attempt - 1, 5), 30_000)
          if (error.message !== lastError) log(`[broker-inbox] cannot reach ${redacted} (attempt ${attempt}): ${error.message}; retrying every ${Math.round(delayMs / 1000)}s up to 30s`)
          lastError = error.message
          await new Promise(resolve => setTimeout(resolve, delayMs).unref?.())
        }
      }
      if (stopped) { await nc.close(); return }
      log(`[broker-inbox] consuming ${agentId} from ${redacted}`)
      const js = jetstream(nc)
      for (const cls of NOTIFY_CLASSES) void consumeLoop(js, cls)
    },
    // Does not wait for a message the harness is still holding: a stuck
    // surface must not hold up shutdown, and that message, unacknowledged, is
    // delivered again to the next consumer.
    async stop() {
      stopped = true
      for (const it of iterators) it.stop()
      if (nc) await nc.close().catch(() => {})
    },
  }
}
