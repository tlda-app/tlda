import {
  DAEMON_CHAT_TYPES,
  DAEMON_CONTROL_TYPES,
  DELIVERY_DIRECT,
  DELIVERY_DURABLE_FIFO,
  DELIVERY_EPHEMERAL_FIFO,
  DELIVERY_LATEST_WINS,
  daemonDeliveryPolicy,
  daemonMessageClass,
} from './delivery-policy.mjs'
import { DAEMON_OUTBOX_ID_FIELD, DAEMON_TRANSPORT_TRACE_FIELD } from '../shared/daemon-delivery.mjs'
import { OUTBOX_BACKPRESSURE_PAUSE_AT, OUTBOX_BACKPRESSURE_RESUME_AT } from './outbox.mjs'

// Silence is measured in releases, but a human reads the dead-letter reason in
// time. Releases are at least one inflight deadline apart, so the count
// implies a minimum; the age states the row's actual lifetime at the decision.
function formatUnansweredAge(ageMs) {
  const totalMinutes = Math.max(0, Math.floor(ageMs / 60_000))
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return hours > 0 ? `${hours}h${minutes}m` : `${minutes}m`
}

export class DaemonDeliveryRuntime {
  constructor({
    outbox,
    send,
    isConnected,
    isReady,
    log = null,
    ephemeralQueueLimit = 200,
    activityDeliveryCounters = null,
    beforeSend = null,
    onDeadLetter = null,
    inflightDeadlineMs,
    flushByteBudget,
    now = () => Date.now(),
    maxInflightPerLane = 100,
    outboxDepthWarnAt = OUTBOX_BACKPRESSURE_PAUSE_AT,
    outboxDepthWarnClearAt = OUTBOX_BACKPRESSURE_RESUME_AT,
    priorityFreshCutoffMs = 30000,
    replyReserveSlots = 10,
    maxUnanswered = 5,
    minUnansweredAgeMs = 3_600_000,
  }) {
    if (!Number.isFinite(inflightDeadlineMs) || inflightDeadlineMs <= 0) {
      throw new Error(`DaemonDeliveryRuntime requires a positive inflightDeadlineMs (got ${JSON.stringify(inflightDeadlineMs)})`)
    }
    if (!Number.isFinite(flushByteBudget) || flushByteBudget <= 0) {
      throw new Error(`DaemonDeliveryRuntime requires a positive flushByteBudget (got ${JSON.stringify(flushByteBudget)})`)
    }
    if (!Number.isInteger(maxInflightPerLane) || maxInflightPerLane <= 0) {
      throw new Error(`DaemonDeliveryRuntime requires a positive integer maxInflightPerLane (got ${JSON.stringify(maxInflightPerLane)})`)
    }
    if (!Number.isFinite(priorityFreshCutoffMs) || priorityFreshCutoffMs < 0) {
      throw new Error(`DaemonDeliveryRuntime requires a non-negative priorityFreshCutoffMs (got ${JSON.stringify(priorityFreshCutoffMs)})`)
    }
    if (!Number.isInteger(replyReserveSlots) || replyReserveSlots < 0 || replyReserveSlots >= maxInflightPerLane) {
      throw new Error(`DaemonDeliveryRuntime requires an integer replyReserveSlots in [0, maxInflightPerLane) (got ${JSON.stringify(replyReserveSlots)})`)
    }
    if (!Number.isInteger(maxUnanswered) || maxUnanswered <= 0) {
      throw new Error(`DaemonDeliveryRuntime requires a positive integer maxUnanswered (got ${JSON.stringify(maxUnanswered)})`)
    }
    if (!Number.isFinite(minUnansweredAgeMs) || minUnansweredAgeMs < 0) {
      throw new Error(`DaemonDeliveryRuntime requires a non-negative minUnansweredAgeMs (got ${JSON.stringify(minUnansweredAgeMs)})`)
    }
    this.outbox = outbox
    this.sendDirect = send
    this.isConnected = isConnected
    this.isReady = isReady
    this.log = log
    this.ephemeralQueueLimit = ephemeralQueueLimit
    // id → { sentAt, type }. A Set was enough while the only exits were ack,
    // error and reconnect; deadline release needs the time, and bounded lanes
    // need the type without reading the durable payload again.
    this.inflight = new Map()
    this.inflightDeadlineMs = inflightDeadlineMs
    this.flushByteBudget = flushByteBudget
    this.maxInflightPerLane = maxInflightPerLane
    this.now = now
    this.ephemeralQueues = new Map()
    this.flushTimer = null
    this.flushRunning = false
    this.droppedCount = 0
    this.droppedWarnAt = 0
    this.activityDeliveryCounters = activityDeliveryCounters
    this.beforeSend = beforeSend
    this.onDeadLetter = onDeadLetter
    this.outboxDepthWarnAt = outboxDepthWarnAt
    this.outboxDepthWarnClearAt = outboxDepthWarnClearAt
    this.priorityFreshCutoffMs = priorityFreshCutoffMs
    this.replyReserveSlots = replyReserveSlots
    this.maxUnanswered = maxUnanswered
    this.minUnansweredAgeMs = minUnansweredAgeMs
    this._depthWarned = false
    this._depthWarnCheckedAt = 0
    this.lastAckAt = null
    // One naturally fresh activity per process; a healthy sample never rearms.
    this.transportOutboxId = null
  }

  send(message) {
    const policy = daemonDeliveryPolicy(message)

    if (policy === DELIVERY_DURABLE_FIFO) {
      const durableId = message?.type === 'rpc-reply' && message.id
        ? `rpc-reply:${message.id}:${message.request_fingerprint || 'unknown'}`
        : null
      const explicitId = message?.[DAEMON_OUTBOX_ID_FIELD] || durableId
      this.outbox.enqueue(message, explicitId ? { id: explicitId } : undefined)
      this.recordActivityDelivery('daemonQueued', message)
      this.maybeWarnOutboxDepth()
      this.scheduleFlush()
      return true
    }

    if (policy === DELIVERY_EPHEMERAL_FIFO) {
      if (this.trySend(message)) return true
      this.enqueueEphemeral(message, false)
      this.warnDropped(message)
      return false
    }

    if (policy === DELIVERY_LATEST_WINS) {
      if (this.trySend(message)) return true
      this.enqueueEphemeral(message, true)
      this.warnDropped(message)
      return false
    }

    if (policy === DELIVERY_DIRECT) {
      // Adoption can time out long after a healthy activity sample was taken.
      // Observe each request using its existing identifiers, without retaining
      // source metadata or changing the direct request/reply delivery path.
      const transport = this.activityDeliveryCounters && message?.type === 'adopt-shadow-history-ref' && message.id
        ? { requestId: message.id, operationId: message.operation_id || null }
        : null
      const observe = transport
        ? event => this.recordTransport(transport, event.phase, event, 'daemonRequestTransport', message.type)
        : null
      if (this.trySend(message, observe)) return true
    }
    this.warnDropped(message)
    return false
  }

  handleAck(outboxId) {
    if (!outboxId) return
    // Upload-direction liveness for the send-stall watchdog: every ack proves
    // a frame we sent arrived and was processed.
    this.lastAckAt = this.now()
    const row = this.outbox.get(outboxId)
    const transport = this.inflight.get(outboxId)?.transport
    if (transport) this.recordTransport(transport, 'ackHandled', { atMs: this.now(), monoMs: performance.now() })
    this.recordActivityDelivery('daemonAcked', row?.payload || { type: row?.type || 'unknown' })
    if (row?.type === 'rpc-reply') {
      const was = this.inflight.get(outboxId)
      const latency = was ? ` after ${Math.max(0, this.now() - was.sentAt)}ms in flight` : ''
      this.log?.info?.(`rpc-reply ${outboxId} acked${latency}`)
    }
    this.outbox.ack(outboxId)
    this.inflight.delete(outboxId)
    this.scheduleFlush()
    return true
  }

  handleError(outboxId, error, { permanent = false } = {}) {
    if (!outboxId) return
    if (permanent) {
      this.outbox.deadLetter(outboxId, error || 'delivery failed')
      this.inflight.delete(outboxId)
      this.onDeadLetter?.(this.outbox.get(outboxId)?.payload, outboxId)
      this.log?.warn?.(`daemon durable message permanently rejected: ${String(error || 'delivery failed')}`)
      return
    }
    this.outbox.markError(outboxId, error || 'delivery failed', { deadLetterEligible: false })
    this.inflight.delete(outboxId)
    this.scheduleFlush()
  }

  // The second bound on an unanswered row: the count threshold was already met
  // by the caller, and the row must also be older than minUnansweredAgeMs. A
  // recent row survives no matter how high its count, so a counter that
  // misbehaves cannot retire fresh work. The reason carries the evidence the
  // decision was made from -- count, created_at, age -- because the reader of
  // that column is whoever wonders, weeks later, why a message vanished.
  maybeDeadLetterUnanswered(outboxId, type, unanswered) {
    let row = null
    try {
      row = this.outbox.get?.(outboxId) ?? null
    } catch {
      row = null
    }
    if (!row || row.deadLetteredAt) return
    const createdAt = row.createdAt ?? null
    const ageMs = createdAt ? this.now() - Date.parse(createdAt) : NaN
    if (!Number.isFinite(ageMs) || ageMs < this.minUnansweredAgeMs) return
    const reason = `unanswered ${unanswered} times over ${formatUnansweredAge(ageMs)}, created ${createdAt}; the server received it and never answered`
    this.outbox.deadLetter(outboxId, reason)
    this.onDeadLetter?.(row.payload ?? null, outboxId)
    this.log?.warn?.(`daemon durable message dead-lettered after ${unanswered} unanswered releases (type=${type || row.type || 'unknown'}, id=${outboxId}) — ${reason}`)
  }

  noteReady() {
    this.inflight.clear()
    this.flushEphemeral()
    this.scheduleFlush()
  }

  scheduleFlush() {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flushDurable()
    }, 0)
  }

  static _orderingStream(row) {
    return null
  }

  // Claim, then read. The window is scanned by id and type; a payload is read
  // and parsed only for a row this tick is going to hand to the socket, and only
  // until the byte budget is spent.
  //
  // The order matters more than it looks. Reading the window with payloads and
  // deciding afterwards means every skipped row is still read from SQLite and
  // JSON.parse'd -- and once the window is in flight, that is the whole cost of
  // the tick and none of it sends anything. Measured on the live daemon: one
  // 100-row window was 11.0 MB, 10.9 MB of it a single row, at 270-702ms of
  // synchronous time per flush. The daemon is a relay as well as a queue, and a
  // relay that blocks for 0.3-0.7s at a time cannot read the acks that would
  // retire the rows making it block.
  //
  // Measured ceiling before this change: 84 delivered/min against 104 produced.
  flushDurable() {
    if (this.flushRunning || !this.isReady() || !this.isConnected()) return
    this.flushRunning = true
    let stoppedOnBudget = false
    try {
      // Ask for the budget PLUS whatever is pinned, so rows awaiting an ack
      // cannot consume the window. Without this the fetch is the bug: pinned
      // rows are counted before the ones that could actually be sent.
      const budget = 100
      const now = this.now()
      for (const [id, inflight] of this.inflight) {
        const { type, sentAt } = inflight
        const heldMs = now - sentAt
        if (heldMs >= this.inflightDeadlineMs) {
          this.log?.warn?.(`daemon durable message unanswered for ${Math.round(heldMs / 1000)}s (type=${type || 'unknown'}, id=${id}) — releasing its delivery slot and offering it again; the server received it and never answered`)
          const unanswered = this.outbox.recordUnanswered(id)
          this.inflight.delete(id)
          // Silence past both bounds retires the row instead of re-offering it.
          // An outbox that cannot report a count (older doubles return
          // undefined) keeps the old behavior: record and re-offer.
          if (Number.isFinite(unanswered) && unanswered >= this.maxUnanswered) {
            this.maybeDeadLetterUnanswered(id, type, unanswered)
          }
          continue
        }
      }
      // The socket being OPEN does not mean the receiver has processed what
      // was handed to it. Without this bound, byte-budgeted ticks put the whole
      // durable queue in flight, so every enqueue/ack scans that entire set and
      // every deadline replays it. Bound the receiver debt without assigning
      // special delivery semantics to any removed message type.
      if (this.inflight.size >= this.maxInflightPerLane) return
      const blocked = new Set()
      let sent = 0
      let remainingBytes = this.flushByteBudget
      // Bulk occupancy at tick start, counted from the inflight map only:
      // types are recorded there at offer time, so no payload is read to
      // count them. Incremented below as this tick offers bulk rows.
      let bulkInflight = 0
      for (const [, entry] of this.inflight) {
        if (daemonMessageClass(entry.type) !== 'control') bulkInflight++
      }
      const drain = (rows) => {
        for (const ref of rows) {
          if (sent >= budget) return true
          const stream = DaemonDeliveryRuntime._orderingStream(ref)
          const inflight = this.inflight.get(ref.id)
          if (inflight !== undefined) {
            // Awaiting an ack and still within the deadline: expired entries
            // were released in one bounded pass above before capacity was
            // calculated. Nothing may overtake it in ITS ordering stream.
            if (stream) blocked.add(stream)
            continue
          }
          if (stream && blocked.has(stream)) continue
          // Reserved reply capacity: bulk may not occupy the last
          // replyReserveSlots of the window, so a full bulk window cannot
          // block control (the 473-534s capture-reply delays). Control needs
          // only a free slot.
          const rowClass = daemonMessageClass(ref.type)
          const bulkCapped = rowClass !== 'control'
            && bulkInflight >= this.maxInflightPerLane - this.replyReserveSlots
          if (this.inflight.size >= this.maxInflightPerLane || bulkCapped) {
            if (stream) blocked.add(stream)
            continue
          }
          // Checked before the read, so an exhausted budget costs nothing. Only
          // consulted BETWEEN rows: the first row of a tick always goes, even if
          // it is larger than the whole budget, or an oversized payload could
          // never be delivered at all.
          if (remainingBytes <= 0) {
            stoppedOnBudget = true
            return true
          }
          // Everything above decided from id and type alone. This is the first
          // line that touches the payload, and it runs only for a row that is
          // about to be handed to the socket.
          const row = this.outbox.getWithSize(ref.id)
          if (!row) continue
          const transport = this.observeEnvelope(row)
          this.inflight.set(row.id, { sentAt: this.now(), type: row.type || '', ...(transport ? { transport } : {}) })
          this.outbox.markAttempt(row.id)
          const payload = transport ? { ...row.payload, [DAEMON_TRANSPORT_TRACE_FIELD]: { attempt: transport.attempt } } : row.payload
          if (!this.trySend(payload, transport ? event => this.recordTransport(transport, event.phase, event) : null)) {
            this.inflight.delete(row.id)
            this.outbox.markTransientError(row.id, 'websocket not open')
            return true
          }
          sent++
          remainingBytes -= row.payloadBytes
          if (rowClass !== 'control') bulkInflight++
          else this.logReplyOffered(row.id, bulkInflight)
          this.recordActivityDelivery('daemonSent', row.payload)
        }
        return false
      }

      // Six priority bands per tick, sharing one budget: control fresh/aged,
      // chat fresh/aged, other fresh/aged. Priority is evaluated by the band
      // queries from (type, event time, cutoff) -- nothing about priority is
      // stored, so an unacked row re-competes at its current rank on retry and
      // aging lowers it. When bulk already saturates its share, only the
      // control bands are claimed: bulk rows could not be offered anyway, so
      // scanning for them would spend the tick's queries for nothing.
      const cutoff = new Date(now - this.priorityFreshCutoffMs).toISOString()
      const controlTypes = [...DAEMON_CONTROL_TYPES]
      const chatTypes = [...DAEMON_CHAT_TYPES]
      const bulkSaturated = bulkInflight >= this.maxInflightPerLane - this.replyReserveSlots
      const bands = bulkSaturated
        ? [
            { types: controlTypes, fresh: true },
            { types: controlTypes, fresh: false },
          ]
        : [
            { types: controlTypes, fresh: true },
            { types: controlTypes, fresh: false },
            { types: chatTypes, fresh: true },
            { types: chatTypes, fresh: false },
            { excludeTypes: [...controlTypes, ...chatTypes], fresh: true },
            { excludeTypes: [...controlTypes, ...chatTypes], fresh: false },
          ]
      let stop = false
      for (const band of bands) {
        if (stop) break
        stop = drain(this.outbox.pendingBandRefs({
          ...band,
          cutoff,
          limit: budget - sent + this.inflight.size,
        }))
      }
      // Once an ordered stream is blocked, re-ask for rows it is not holding up.
      if (!stop && sent < budget && blocked.size && this.inflight.size < this.maxInflightPerLane) {
        drain(this.outbox.pendingRefsExcludingTypes([...blocked], budget - sent))
      }
    } finally {
      this.flushRunning = false
    }
    // Yield and come back. Stopping on the byte budget means there is more to
    // send and the queue would otherwise wait for the next unrelated send to
    // schedule a tick. Only on the budget: rescheduling when the window is
    // fully in flight would rebuild the busy loop this removes.
    if (stoppedOnBudget) this.scheduleFlush()
  }

  // Reply lifecycle observability: the capture investigation could not recover
  // per-id send timestamps after the fact. Replies are rare (~0.6/s at the
  // incident peak), so an always-on info line per offer and ack is cheap and
  // permanently answers "where did this reply wait".
  logReplyOffered(outboxId, bulkInflight) {
    if (!this.log?.info) return
    const controlInflight = this.inflight.size - bulkInflight
    this.log.info(`offering rpc-reply ${outboxId} (bulkInflight=${bulkInflight} controlInflight=${controlInflight})`)
  }

  // Depth alerting for the outbox nobody watched: on 2026-10-01 a 60k backlog
  // sat for 11 minutes before Skip noticed missing chat. Checked on the
  // enqueue path (not the flush path) so it also fires while the socket is
  // down -- exactly when the queue grows fastest. Throttled to one probe per
  // second and edge-triggered, so a sustained backlog warns once and clears
  // once. Outboxes without a depth probe skip silently.
  maybeWarnOutboxDepth() {
    const outbox = this.outbox
    const probe = typeof outbox?.outboxDepth === 'function'
      ? () => outbox.outboxDepth()
      : typeof outbox?.pendingCount === 'function'
        ? () => ({ pending: outbox.pendingCount() })
        : null
    if (!probe) return
    const now = this.now()
    if (now - this._depthWarnCheckedAt < 1000) return
    this._depthWarnCheckedAt = now
    let depth
    try {
      depth = probe()
    } catch {
      return
    }
    const pending = depth?.pending ?? 0
    if (!this._depthWarned && Number.isFinite(this.outboxDepthWarnAt) && pending >= this.outboxDepthWarnAt) {
      this._depthWarned = true
      const detail = depth?.byType
        ? ` live=${depth.live ?? '?'} historical=${depth.historical ?? '?'} byType=${JSON.stringify(depth.byType)}`
        : ''
      this.log?.warn?.(`daemon outbox depth ${pending} crossed warn threshold ${this.outboxDepthWarnAt} (history-walk backfill pauses above this line);${detail} control rows still jump the queue`)
    } else if (this._depthWarned && Number.isFinite(this.outboxDepthWarnClearAt) && pending <= this.outboxDepthWarnClearAt) {
      this._depthWarned = false
      this.log?.info?.(`daemon outbox depth ${pending} back under ${this.outboxDepthWarnClearAt}; history-walk backfill resumed`)
    }
  }

  dispose() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
  }

  flushEphemeral() {
    if (!this.isConnected()) return
    for (const [key, queue] of this.ephemeralQueues) {
      while (queue.length > 0) {
        if (!this.trySend(queue[0])) return
        queue.shift()
      }
      this.ephemeralQueues.delete(key)
    }
  }

  observeEnvelope(row) {
    if (!this.activityDeliveryCounters || row.type !== 'activity-event' || row.payload?.historical === true) return null
    const sourceAtMs = Date.parse(row.payload?.ts)
    if (!this.transportOutboxId && Number.isFinite(sourceAtMs) && this.now() - sourceAtMs <= 30000) {
      this.transportOutboxId = row.id
    }
    if (row.id !== this.transportOutboxId) return null
    const transport = {
      outboxId: row.id, operationId: row.payload?.operation_id || null,
      attempt: (row.attempts || 0) + 1,
      sourceAtMs: Number.isFinite(sourceAtMs) ? sourceAtMs : null,
      constructedAtMs: row.payload?.daemon_sent_at_ms ?? null,
      enqueuedAtMs: Date.parse(row.createdAt),
    }
    this.recordTransport(transport, 'offer', { atMs: this.now(), monoMs: performance.now() })
    return transport
  }

  recordTransport(transport, phase, timing, stage = 'daemonTransport', type = 'activity-event') {
    transport[phase] = { ...timing }
    try {
      this.activityDeliveryCounters.record(stage, { type }, 1, { transport })
    } catch {
      this.log?.warn?.('Daemon transport observation failed; its timing is unavailable')
    }
  }

  noteAckDecoded(outboxId) {
    const transport = this.inflight.get(outboxId)?.transport
    if (transport) this.recordTransport(transport, 'ackDecoded', { atMs: this.now(), monoMs: performance.now() })
  }

  trySend(message, observe = null) {
    try {
      this.beforeSend?.(message)
      return (observe ? this.sendDirect(message, observe) : this.sendDirect(message)) === true
    } catch (e) {
      this.log?.warn?.(`daemon delivery send failed for ${message?.type || 'unknown'}: ${e.message}`)
      return false
    }
  }

  enqueueEphemeral(message, latestWins) {
    const key = this.ephemeralKey(message)
    if (latestWins) {
      this.ephemeralQueues.set(key, [message])
      return
    }
    const queue = this.ephemeralQueues.get(key) || []
    queue.push(message)
    while (queue.length > this.ephemeralQueueLimit) queue.shift()
    this.ephemeralQueues.set(key, queue)
  }

  ephemeralKey(message) {
    return `${message?.type || 'unknown'}:${message?.agent_id || message?.agentId || message?.tmux_session || 'global'}`
  }

  warnDropped(message) {
    this.droppedCount++
    this.recordActivityDelivery('daemonDropped', message)
    const now = Date.now()
    if (now - this.droppedWarnAt > 5000) {
      this.log?.warn?.(`dropping messages (ws not open); dropped ${this.droppedCount} since last warn; sample type=${message?.type}`)
      this.droppedCount = 0
      this.droppedWarnAt = now
    }
  }

  recordActivityDelivery(stage, message) {
    this.activityDeliveryCounters?.record?.(stage, message, 1, {
      agent: message?.agent_id || message?.agentId || null,
      tool: message?.tool || null,
    })
  }
}
