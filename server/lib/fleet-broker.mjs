// Agent notifications over the broker (docs/messaging-broker.md). The
// server publishes one directed notification to each agent its address and
// subscription rules chose; the agent's MCP shows it to the harness and
// acknowledges it. Mail itself stays in fleet.db and is read with inbox().
//
// Absent `broker:` in server.yaml, nothing here is constructed and no agent is
// notified; the server says so at startup.
import net from 'node:net'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, JetStreamApiError, AckPolicy, DeliverPolicy } from '@nats-io/jetstream'
import { parseDurationMs } from '../../shared/inbox-attention.mjs'
import { NOTIFY_CLASSES, NOTIFY_STREAM, notifyClass, notifyDurable, notifySubject } from '../../shared/fleet-notify-subjects.mjs'

// Eight observations at a time over 500 rows must fit the MCP's 10s request
// budget even when the broker does not answer. This is a NATS request timeout,
// not a race that leaves the underlying request running.
export const ROSTER_CHANNEL_TIMEOUT_MS = 100

export function notifyStreamConfigs({ maxBytes, maxAge, duplicateWindow }) {
  const common = {
    storage: 'file',
    retention: 'limits',
    discard: 'old',
    max_bytes: maxBytes,
    max_age: parseDurationMs(maxAge) * 1e6,
    duplicate_window: parseDurationMs(duplicateWindow) * 1e6,
  }
  return [
    { ...common, name: NOTIFY_STREAM.msg, subjects: ['notify.*.msg'], max_msgs_per_subject: 1 },
    { ...common, name: NOTIFY_STREAM.ctl, subjects: ['notify.*.ctl'] },
  ]
}

// One durable per agent per class, created before the first notification to
// that agent so one waits for an agent that is away. The MCP only binds to it.
// Adding an identical config is a no-op.
//
// A new durable starts at the next notification (`DeliverPolicy.New`). The
// streams keep acknowledged notices until max_age, so a durable that starts
// at the first stored message would show a recreated agent its old notices
// again. The server creates the durable before publishing, so the notice
// that prompted it is still delivered.
//
// `ackWait` (server.yaml broker.ackWait) is how long the consumer waits for the
// MCP to acknowledge a notification before delivering it again. The MCP
// acknowledges once the harness has the notice, and hands it back itself when
// it could not show it; a notice delivered again is what `channel-silent` is.
export function notifyConsumerConfig(agentId, cls, ackWait) {
  return {
    durable_name: notifyDurable(agentId, cls),
    filter_subject: notifySubject(agentId, cls),
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.New,
    ack_wait: parseDurationMs(ackWait) * 1e6,
    max_deliver: -1,
  }
}

export async function ensureStream(jsm, wanted) {
  try {
    await jsm.streams.info(wanted.name)
  } catch (error) {
    if (!(error instanceof JetStreamApiError) || error.status !== 404) throw error
    return (await jsm.streams.add(wanted)).config
  }
  return (await jsm.streams.update(wanted.name, wanted)).config
}

export class BrokerUnavailableError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BrokerUnavailableError'
  }
}

export function brokerCredentials(config, environment = process.env) {
  if (!config.user) return {}
  const pass = environment[config.passwordEnv]
  if (!pass) throw new Error(`broker.passwordEnv names ${config.passwordEnv}, which is not set in this server's environment`)
  return { user: config.user, pass }
}

// The text the harness shows. Ordinary mail keeps only the newest notification,
// so it says how much is waiting.
export function notificationText(text, unread) {
  return Number.isInteger(unread) && unread > 1 ? `${text} (${unread} unread)` : text
}

// What the server has seen of the agent's reader, as a symptom for its daemon:
// nobody is pulling notifications (no process, or no MCP), or the reader is
// pulling and not acknowledging (it is stuck). Null when neither.
export function readerSymptom(info) {
  if (!info) return 'no-channel'
  // An intentional hold may already have been redelivered. NATS refreshes
  // delivered.last_active on the reader's +WPI progress acknowledgments.
  // That broker lease proves activity only until ack_wait, so a crashed
  // reader cannot hide forever behind an unacknowledged message.
  const sinceProgressMs = Date.parse(info.ts) - Date.parse(info.delivered?.last_active)
  const ackWaitMs = Number(info.config?.ack_wait) / 1e6
  if ((info.num_ack_pending || 0) > 0 && sinceProgressMs >= 0 && sinceProgressMs < ackWaitMs) return null
  if ((info.num_waiting || 0) === 0) return 'no-channel'
  if ((info.num_ack_pending || 0) > 0 && (info.num_redelivered || 0) > 0) return 'channel-silent'
  return null
}

/**
 * Connects once at startup and keeps reconnecting. `connected()` is the live
 * connection, from the client's own disconnect/reconnect events. A publish
 * while disconnected fails at once with `BrokerUnavailableError` rather than
 * after the client's timeout; nothing is retried here (the server holds what
 * it could not publish: see `onReconnect`).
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
  const rosterJsm = await jetstreamManager(nc, { timeout: ROSTER_CHANNEL_TIMEOUT_MS, checkAPI: false })
  for (const stream of notifyStreamConfigs(config)) await ensureStream(jsm, stream)
  const js = jetstream(nc)
  const ensured = new Map()
  let connected = true
  let disconnectedAt = null
  const reconnectListeners = new Set()
  ;(async () => {
    for await (const status of nc.status()) {
      if (status.type === 'disconnect') {
        if (!connected) continue
        connected = false
        disconnectedAt = disconnectedAt || new Date().toISOString()
        log.warn?.(`[broker] disconnected from ${config.url}`)
      } else if (status.type === 'reconnect') {
        if (connected) continue
        connected = true
        log.log?.(`[broker] reconnected to ${config.url} (down since ${disconnectedAt})`)
        disconnectedAt = null
        for (const listener of reconnectListeners) {
          try { listener() } catch (error) { log.error?.(`[broker] reconnect listener failed: ${error?.message || error}`) }
        }
      }
    }
  })().catch(error => log.error?.(`[broker] status watch ended: ${error?.message || error}`))
  log.log?.(`[broker] connected to ${config.url}; ${Object.values(NOTIFY_STREAM).join(', ')} max_bytes=${config.maxBytes} max_age=${config.maxAge} duplicate_window=${config.duplicateWindow} ack_wait=${config.ackWait}`)

  async function ensureConsumers(agentId) {
    let ready = ensured.get(agentId)
    if (!ready) {
      ready = (async () => {
        for (const cls of NOTIFY_CLASSES) {
          const stream = NOTIFY_STREAM[cls]
          const wanted = notifyConsumerConfig(agentId, cls, config.ackWait)
          let existing = null
          try {
            existing = await jsm.consumers.info(stream, wanted.durable_name)
          } catch (error) {
            if (!(error instanceof JetStreamApiError) || error.status !== 404) throw error
          }
          // NATS cannot change a durable's deliver policy, and durables made
          // before DeliverPolicy.New keep the one they were made with.
          await jsm.consumers.add(stream, existing ? { ...wanted, deliver_policy: existing.config.deliver_policy } : wanted)
        }
      })()
      ensured.set(agentId, ready)
    }
    try { await ready } catch (error) {
      if (ensured.get(agentId) === ready) ensured.delete(agentId)
      throw error
    }
  }

  async function observeReader(agentId, manager) {
    if (!connected || nc.isClosed()) throw new BrokerUnavailableError('broker is not connected; reader health is unknown')
    let info = null
    try {
      info = await manager.consumers.info(NOTIFY_STREAM.msg, notifyDurable(agentId, 'msg'))
    } catch (error) {
      if (!(error instanceof JetStreamApiError) || error.status !== 404) throw error
    }
    // An observation, not an outage start time. A roster read must not create
    // consumers or retain a stale channel verdict after the reader reconnects.
    return { symptom: readerSymptom(info), observed_at: info?.ts || new Date().toISOString() }
  }

  return {
    // The same connection, for the daemon link (server/lib/daemon-broker-link.mjs).
    transport: { nc, js, jsm },
    connected: () => connected && !nc.isClosed(),
    disconnectedSince: () => disconnectedAt,
    onReconnect(listener) {
      reconnectListeners.add(listener)
      return () => reconnectListeners.delete(listener)
    },
    /**
     * Publish one notification to one agent and wait for the PubAck. `msgId`
     * makes a repeat of the same notification (a retried send) a duplicate.
     */
    async publishNotification({ agentId, text, priority, unread, eventIds = [], traceId = null, msgId = null }) {
      if (!connected || nc.isClosed()) throw new BrokerUnavailableError(`broker ${config.url} unreachable since ${disconnectedAt || 'its connection closed'}`)
      await ensureConsumers(agentId)
      const cls = notifyClass(priority)
      const payload = {
        v: 2,
        recipient: agentId,
        text: notificationText(text, unread),
        priority: priority || 'normal',
        unread: Number.isInteger(unread) ? unread : null,
        event_ids: eventIds,
        trace_id: traceId,
      }
      const ack = await js.publish(notifySubject(agentId, cls), JSON.stringify(payload), msgId ? { msgID: msgId } : undefined)
      return { stream: ack.stream, seq: ack.seq, duplicate: ack.duplicate, class: cls }
    },
    /** Wake/notify preserves its ensure-then-read contract. */
    async readerHealth(agentId) {
      await ensureConsumers(agentId)
      return observeReader(agentId, jsm)
    },
    /** A roster observation never creates a consumer or changes wake behavior. */
    rosterReaderHealth: agentId => observeReader(agentId, rosterJsm),
    // Death ends delivery; hibernation leaves these durables waiting for the
    // agent. Drop the ensure cache even on a partial failure so reanimation
    // can recreate both consumers through the ordinary notification path.
    async deleteAgentConsumers(agentId) {
      // The creation's caller reports its failure. Here it only needs to
      // finish before deletion, so a late add cannot recreate a dead durable.
      await Promise.allSettled([ensured.get(agentId)])
      ensured.delete(agentId)
      await Promise.all(NOTIFY_CLASSES.map(async cls => {
        const stream = NOTIFY_STREAM[cls]
        const consumer = notifyDurable(agentId, cls)
        try {
          if (!await jsm.consumers.delete(stream, consumer)) throw new Error('broker did not confirm deletion')
        } catch (error) {
          if (error instanceof JetStreamApiError && error.status === 404) return
          throw new Error(`broker could not delete ${stream}/${consumer} for retired ${agentId}: ${error.message}`, { cause: error })
        }
      }))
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
