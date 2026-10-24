// This MCP's agent inbox over JetStream (docs/messaging-broker-plan.md). It
// binds the two durable consumers the server created for the agent -- control
// and ordinary mail, consumed separately so a stop is never queued behind a
// backlog -- and hands each message to the harness. A message is acknowledged
// only once the harness has it; that acknowledgment is "delivered". One it
// could not surface is handed back for a later redelivery. Whether a message
// was already surfaced (by the old notification path, or as an earlier copy)
// is the `surface` callback's question: it answers true for one it has
// already shown, and the message is acknowledged.
//
// The NATS client is loaded only when a server offers /nats, so an install
// without it, or a server without a broker, runs the old path alone.
import { INBOX_CLASSES, INBOX_STREAM, inboxDurable } from '../../shared/fleet-inbox-subjects.mjs'

export const REDELIVER_AFTER_FAILURE_MS = 30_000
export const BIND_RETRY_MS = 30_000

async function loadNatsClient() {
  const [{ wsconnect }, { jetstream }] = await Promise.all([import('@nats-io/nats-core'), import('@nats-io/jetstream')])
  return { wsconnect, jetstream }
}

export function brokerSocketUrl(fleetWsServer, token) {
  const url = new URL('/nats', fleetWsServer)
  if (token) url.searchParams.set('token', token)
  return url.toString()
}

// A message this consumer should never have been given, or cannot read, is
// terminated rather than redelivered forever.
export function isInboxPayloadFor(payload, agentId) {
  return !!payload && typeof payload === 'object' && Number.isFinite(payload.event_id) && payload.recipient === agentId
}

export function createBrokerInbox({
  url,
  agentId,
  surface,
  log = () => {},
  loadClient = loadNatsClient,
  bindRetryMs = BIND_RETRY_MS,
  redeliverAfterFailureMs = REDELIVER_AFTER_FAILURE_MS,
}) {
  let nc = null
  let stopped = false
  const iterators = new Set()
  const redacted = url.replace(/token=[^&]+/, 'token=***')

  async function handle(m) {
    let payload = null
    try { payload = m.json() } catch { payload = null }
    if (!isInboxPayloadFor(payload, agentId)) {
      log(`[broker-inbox] dropped a message not addressed to ${agentId} or not an inbox payload (subject ${m.subject}, seq ${m.seq})`)
      m.term()
      return
    }
    let surfaced = false
    try {
      surfaced = await surface(payload)
    } catch (error) {
      log(`[broker-inbox] could not surface event ${payload.event_id}: ${error.message}; redelivery in ${redeliverAfterFailureMs}ms`)
    }
    // After stop() the connection is closed and the broker will redeliver
    // whatever was not acknowledged; there is nothing to report.
    try {
      if (surfaced) m.ack()
      else m.nak(redeliverAfterFailureMs)
    } catch (error) {
      if (!stopped) log(`[broker-inbox] could not ${surfaced ? 'acknowledge' : 'hand back'} event ${payload.event_id}: ${error.message}`)
    }
  }

  async function consumeLoop(js, cls) {
    const durable = inboxDurable(agentId, cls)
    let lastError = null
    while (!stopped) {
      try {
        const consumer = await js.consumers.get(INBOX_STREAM, durable)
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
        // The server creates the consumer before the first message to this
        // agent, so "not found" is ordinary until then. Say each new reason once.
        if (error.message !== lastError) log(`[broker-inbox] ${durable}: ${error.message}; retrying every ${bindRetryMs}ms`)
        lastError = error.message
      }
      if (!stopped) await new Promise(resolve => setTimeout(resolve, bindRetryMs).unref?.())
    }
  }

  return {
    /** Resolves once connected; rejects (and leaves nothing running) when /nats is not there. */
    async start() {
      const { wsconnect, jetstream } = await loadClient()
      nc = await wsconnect({ servers: url, name: `tlda-mcp ${agentId}`, maxReconnectAttempts: -1, reconnectTimeWait: 2000 })
      if (stopped) { await nc.close(); return }
      log(`[broker-inbox] consuming ${agentId} from ${redacted}`)
      const js = jetstream(nc)
      for (const cls of INBOX_CLASSES) void consumeLoop(js, cls)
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
