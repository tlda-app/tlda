// JetStream delivery for accepted fleet chat (stage 1 of
// docs/messaging-broker-plan.md). The server publishes one INBOX message per
// recipient after the event is stored in fleet.db and before the sender is
// answered; fleet.db stays the system of record and the existing notification
// path keeps running beside this one until stage 3 removes it.
//
// Absent `broker:` in server.yaml, nothing here is constructed.
import net from 'node:net'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, JetStreamApiError, AckPolicy, DeliverPolicy } from '@nats-io/jetstream'
import { parseDurationMs } from '../../shared/inbox-attention.mjs'
import { INBOX_CLASSES, INBOX_STREAM, inboxDurable, inboxFilter, inboxMsgId, inboxSubject } from '../../shared/fleet-inbox-subjects.mjs'

export { INBOX_STREAM }

// How long a consumer waits for the MCP to acknowledge a message before
// delivering it again. The MCP acknowledges once the harness has the notice,
// and asks for a later redelivery itself when it could not surface it.
export const INBOX_ACK_WAIT_NS = 30e9

// Built from the stored row, never from the request, so a retry republishes
// exactly what fleet.db holds.
export function inboxPayload(event, recipient) {
  return {
    v: 1,
    event_id: Number(event.id),
    type: event.type,
    timestamp: event.timestamp,
    from: event.from ?? null,
    recipient,
    text: event.text ?? '',
    priority: event.metadata?.priority || 'normal',
    trace_id: event.metadata?.trace_id || null,
  }
}

export function inboxStreamConfig({ inboxMaxBytes, inboxMaxAge, duplicateWindow }) {
  return {
    name: INBOX_STREAM,
    subjects: ['inbox.>'],
    storage: 'file',
    retention: 'limits',
    discard: 'old',
    max_bytes: inboxMaxBytes,
    max_age: parseDurationMs(inboxMaxAge) * 1e6,
    duplicate_window: parseDurationMs(duplicateWindow) * 1e6,
  }
}

// One durable per agent per class. Created by the server before the first
// publish to that agent, so mail queues for an agent that has never connected;
// the MCP only binds to it. Adding an identical config is a no-op.
export function inboxConsumerConfig(agentId, cls) {
  return {
    durable_name: inboxDurable(agentId, cls),
    filter_subject: inboxFilter(agentId, cls),
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.All,
    ack_wait: INBOX_ACK_WAIT_NS,
    max_deliver: -1,
  }
}

export async function ensureInboxStream(jsm, config) {
  const wanted = inboxStreamConfig(config)
  try {
    await jsm.streams.info(INBOX_STREAM)
  } catch (error) {
    if (!(error instanceof JetStreamApiError) || error.status !== 404) throw error
    return (await jsm.streams.add(wanted)).config
  }
  return (await jsm.streams.update(INBOX_STREAM, wanted)).config
}

export function brokerCredentials(config, environment = process.env) {
  if (!config.user) return {}
  const pass = environment[config.passwordEnv]
  if (!pass) throw new Error(`broker.passwordEnv names ${config.passwordEnv}, which is not set in this server's environment`)
  return { user: config.user, pass }
}

/**
 * Connects once at startup and keeps reconnecting. A publish made while the
 * broker is unreachable fails after the client's own timeout and is reported
 * per recipient; it never blocks the old delivery path.
 */
export async function createFleetBroker(config, { connectImpl = connect, log = console, environment = process.env } = {}) {
  const nc = await connectImpl({
    servers: config.url,
    name: 'tlda-server',
    waitOnFirstConnect: true,
    maxReconnectAttempts: -1,
    ...brokerCredentials(config, environment),
  })
  const jsm = await jetstreamManager(nc)
  const stream = await ensureInboxStream(jsm, config)
  const js = jetstream(nc)
  const ensured = new Set()
  log.log?.(`[broker] connected to ${config.url}; ${INBOX_STREAM} max_bytes=${stream.max_bytes} max_age=${config.inboxMaxAge} duplicate_window=${config.duplicateWindow}`)

  async function ensureConsumers(recipient) {
    if (ensured.has(recipient)) return
    for (const cls of INBOX_CLASSES) await jsm.consumers.add(INBOX_STREAM, inboxConsumerConfig(recipient, cls))
    ensured.add(recipient)
  }

  return {
    /**
     * Publish one stored event to each recipient's inbox subject and wait for
     * every PubAck. Returns what happened per recipient; a duplicate means the
     * broker already held this event for that recipient (a retried send).
     */
    async publishEvent(event, recipients) {
      const published = [], duplicate = [], failed = []
      await Promise.all(recipients.map(async recipient => {
        try {
          await ensureConsumers(recipient)
          const ack = await js.publish(inboxSubject(recipient, event.metadata?.priority), JSON.stringify(inboxPayload(event, recipient)), { msgID: inboxMsgId(event.id, recipient) })
          ;(ack.duplicate ? duplicate : published).push({ recipient, seq: ack.seq })
        } catch (error) {
          failed.push({ recipient, error: error?.message || String(error) })
        }
      }))
      return { published, duplicate, failed }
    },
    async close() {
      await nc.close()
    },
  }
}

// Hop-by-hop and credential headers are not forwarded: the bearer token and
// cookies authenticated the caller to tlda (the upgrade handler's token check)
// and mean nothing to the broker, which treats every connection on its
// loopback WebSocket listener as the restricted `agents` user.
const DROPPED_UPGRADE_HEADERS = new Set(['host', 'authorization', 'cookie', 'proxy-authorization', 'x-forwarded-for', 'forwarded'])

/**
 * Forward an already-authenticated `/nats` WebSocket upgrade to the broker's
 * loopback listener and pipe the two sockets together. The request line names
 * `/`, so a `?token=` in the caller's URL is not passed on either.
 */
export function proxyBrokerUpgrade(req, socket, head, upstreamUrl, { log = console } = {}) {
  const upstreamTarget = new URL(upstreamUrl)
  const lines = [`GET / HTTP/1.1`, `Host: ${upstreamTarget.host}`]
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (!DROPPED_UPGRADE_HEADERS.has(req.rawHeaders[i].toLowerCase())) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
  }
  let connected = false
  const upstream = net.connect(Number(upstreamTarget.port || 80), upstreamTarget.hostname, () => {
    connected = true
    upstream.write(lines.join('\r\n') + '\r\n\r\n')
    if (head?.length) upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.on('error', error => {
    if (!connected) {
      log.error?.(`[broker] /nats: broker WebSocket listener ${upstreamUrl} refused the connection: ${error.message}`)
      socket.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nbroker WebSocket listener ${upstreamUrl} is not accepting connections: ${error.message}\n`)
      return
    }
    socket.destroy()
  })
  upstream.on('close', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
  socket.on('close', () => upstream.destroy())
}
