// JetStream delivery for accepted fleet chat (stage 1 of
// docs/messaging-broker-plan.md). The server publishes one INBOX message per
// recipient after the event is stored in fleet.db and before the sender is
// answered; fleet.db stays the system of record and the existing notification
// path keeps running beside this one until stage 3 removes it.
//
// Absent `broker:` in server.yaml, nothing here is constructed.
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, JetStreamApiError } from '@nats-io/jetstream'
import { parseDurationMs } from '../../shared/inbox-attention.mjs'

export const INBOX_STREAM = 'INBOX'

// One subject token per agent id. Ids are `fleet:<hex>` today; anything outside
// the plain set is %-escaped (and so is `%`), which keeps the mapping injective
// and keeps `.`, `*`, `>` and whitespace out of the subject.
export function subjectToken(agentId) {
  const id = String(agentId)
  if (!id) throw new Error('empty agent id has no inbox subject')
  return id.replace(/[^A-Za-z0-9_:-]/g, c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0'))
}

// Control is drained before ordinary mail by the consumer. Urgent covers the
// owner's messages, which the chat handler already marks urgent.
export function inboxClass(priority) {
  return priority === 'urgent' ? 'ctl' : 'msg'
}

export function inboxSubject(agentId, priority) {
  return `inbox.${subjectToken(agentId)}.${inboxClass(priority)}`
}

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

export function inboxMsgId(eventId, recipient) {
  return `${Number(eventId)}:${recipient}`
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

/**
 * Connects once at startup and keeps reconnecting. A publish made while the
 * broker is unreachable fails after the client's own timeout and is reported
 * per recipient; it never blocks the old delivery path.
 */
export async function createFleetBroker(config, { connectImpl = connect, log = console } = {}) {
  const nc = await connectImpl({
    servers: config.url,
    name: 'tlda-server',
    waitOnFirstConnect: true,
    maxReconnectAttempts: -1,
  })
  const jsm = await jetstreamManager(nc)
  const stream = await ensureInboxStream(jsm, config)
  const js = jetstream(nc)
  log.log?.(`[broker] connected to ${config.url}; ${INBOX_STREAM} max_bytes=${stream.max_bytes} max_age=${config.inboxMaxAge} duplicate_window=${config.duplicateWindow}`)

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
