import {
  DAEMON_OUTBOX_ACK_TYPE,
  DAEMON_OUTBOX_ERROR_TYPE,
  DAEMON_OUTBOX_ID_FIELD,
  DAEMON_TRANSPORT_TRACE_FIELD,
  SERVER_DAEMON_OUTBOX_ACK_TYPE,
  SERVER_DAEMON_OUTBOX_ERROR_TYPE,
} from '../../shared/daemon-delivery.mjs'
import { sendWithTransportDiagnostics } from '../../shared/ws-transport-diagnostics.mjs'

export function daemonOutboxId(msg) {
  return msg?.[DAEMON_OUTBOX_ID_FIELD] || null
}

export function createDaemonWsControlPlane({
  daemonConnections,
  serverDaemonOutboxInflight,
  fleetStore,
  socketCanAcceptMore = () => true,
  clock = () => new Date().toISOString(),
  setTimeoutFn = setTimeout,
  log = console,
  classifyServerDaemonOutboxError = () => 'retry',
  onPermanentServerDaemonOutboxError = null,
  replayProcessedDaemonMessage = null,
  // Per-envelope dispatch diagnostics. Called once per daemon frame with
  // { type, outboxId, kind, queueWaitMs, handlerMs, markProcessedMs, error }.
  // Null by default: no recording, no logging, dispatch behavior unchanged.
  // The daemon frame dispatcher serializes every frame on one chain (see
  // unified-server.mjs /ws/fleet-daemon), so one slow frame head-of-line
  // blocks every later ACK — this hook exists so the next recurrence leaves
  // the first slow frame identified. Ordering is untouched: diagnostics
  // observe, they never reorder or parallelize.
  onDispatchDiag = null,
  performanceNow = () => performance.now(),
  // Stall reporter. While one envelope is being processed, this fires with
  // { type, outboxId, elapsedMs, count } once the envelope exceeds
  // stallWarnAfterMs, and again every stallWarnEveryMs until it settles.
  // Observation only: it never answers, reorders, or skips the frame, and the
  // only state is the timer and start stamp held by the in-flight call. A
  // frame that never settles reports once a minute until the process ends,
  // which is the point: on 2026-10-08 the daemon-ws chain answered nothing
  // for 15 minutes and the server log could not name the frame it was on.
  // Null by default: no timers, dispatch behavior unchanged.
  onStalledFrame = null,
  stallWarnAfterMs = 30_000,
  stallWarnEveryMs = 60_000,
  clearTimeoutFn = clearTimeout,
} = {}) {
  // No store-missing guard on either of these. A null statement used to mean
  // "never processed" and "don't record", which would have replayed every
  // redelivered envelope forever without saying anything. The store is not
  // optional here; if it is missing the call throws, which is the correct
  // outcome for a server that cannot tell duplicates from new work.
  async function isProcessedDaemonOutboxMessage(msg) {
    const outboxId = daemonOutboxId(msg)
    if (!outboxId) return false
    return !!(await fleetStore.daemonOutboxWasProcessed(outboxId))
  }

  async function markDaemonOutboxMessageProcessed(msg) {
    const outboxId = daemonOutboxId(msg)
    if (!outboxId) return
    await fleetStore.markDaemonOutboxProcessed(outboxId, msg.type || 'unknown', clock())
  }

  function ackDaemonOutboxMessage(ws, msg, transport = null) {
    const outboxId = daemonOutboxId(msg)
    if (!outboxId || ws.readyState !== 1) return
    const data = JSON.stringify({ type: DAEMON_OUTBOX_ACK_TYPE, outbox_id: outboxId })
    if (!transport) ws.send(data)
    else {
      transport.ackOffered = { atMs: Date.now(), monoMs: performanceNow() }
      sendWithTransportDiagnostics(ws, data, event => {
        transport[`ack_${event.phase}`] = event
        recordTransportDiagnostic(msg.type, outboxId, transport)
      })
    }
  }

  function recordTransportDiagnostic(type, outboxId, transport) {
    try {
      onDispatchDiag?.({ type, outboxId, kind: 'transport', transport: structuredClone(transport) })
    } catch {
      log.error?.('Daemon transport observation failed; its timing is unavailable')
    }
  }

  function errorDaemonOutboxMessage(ws, msg, error) {
    const outboxId = daemonOutboxId(msg)
    if (!outboxId || ws.readyState !== 1) return
    ws.send(JSON.stringify({
      type: DAEMON_OUTBOX_ERROR_TYPE,
      outbox_id: outboxId,
      error: String(error?.message || error || 'delivery failed'),
      permanent: error?.permanent === true,
    }))
  }

  async function enqueueDaemonMessage(daemonKey, message, { dedupeKey = null } = {}) {
    const id = await fleetStore.serverDaemonOutboxEnqueue(daemonKey, message, { dedupeKey })
    // Not awaited: enqueueing is durable, and a caller enqueueing a message
    // must not block on the daemon socket accepting it. The returned promise
    // never rejects — flushServerDaemonOutbox catches and logs — so dropping
    // it here cannot produce an unhandled rejection. Spelled `void` so the
    // async-cascade guard can tell a deliberate drop from a forgotten await.
    void flushServerDaemonOutbox(daemonKey)
    return id
  }

  async function ackServerDaemonOutboxMessage(msg) {
    const outboxId = msg?.outbox_id
    if (!outboxId) return
    await fleetStore.serverDaemonOutboxAck(outboxId)
    serverDaemonOutboxInflight.delete(outboxId)
  }

  async function errorServerDaemonOutboxMessage(msg) {
    const outboxId = msg?.outbox_id
    if (!outboxId) return
    const daemonKey = serverDaemonOutboxInflight.get(outboxId)
    const row = await fleetStore.serverDaemonOutboxGet(outboxId)
    const disposition = classifyServerDaemonOutboxError({ outboxId, daemonKey, msg, row })
    if (disposition === 'terminal') {
      await fleetStore.serverDaemonOutboxAck(outboxId)
      serverDaemonOutboxInflight.delete(outboxId)
      await onPermanentServerDaemonOutboxError?.({ outboxId, daemonKey, msg, row })
      return
    }
    await fleetStore.serverDaemonOutboxMarkError(outboxId, msg.error || 'receiver did not accept delivery')
    serverDaemonOutboxInflight.delete(outboxId)
    if (daemonKey) {
      const timer = setTimeoutFn(() => flushServerDaemonOutbox(daemonKey), 1000)
      timer?.unref?.()
    }
  }

  // One flush at a time per daemon, chained.
  //
  // This is not new caution — it is an invariant the synchronous version got
  // for free and the store moving off this thread takes away. Every ledger call
  // inside the loop is now a boundary crossing, so two overlapping flushes for
  // one daemon read the same pending page and interleave: the second sends a
  // later row while the first is still awaiting markAttempt on an earlier one,
  // and the queue goes out over the socket in an order that is not the order it
  // reported. Chaining restores exactly the serialization the single-threaded
  // loop provided.
  //
  // Claiming the row in serverDaemonOutboxInflight before the first await is
  // NOT sufficient on its own. It prevents a row being sent twice, and that is
  // all it prevents; the reordering survives it. Measured, because reasoning
  // about it goes wrong in both directions — scratch/outbox-ordering.mjs drives
  // three concurrent flushes over a real store and compares against the order
  // the queue itself reported. With the chain, byte-identical. Without it, and
  // with one crossing slower than the rest the way a real worker reply is, the
  // first row arrives LAST.
  //
  // "In order" here means the outbox's own order, `created_at ASC, id ASC` —
  // not enqueue order, which it has never guaranteed, because ids are random
  // UUIDs and rows enqueued in the same millisecond tie on created_at.
  //
  // The map holds one settled promise per daemon key, so it is bounded by the
  // number of daemons, not by traffic.
  const flushChain = new Map()

  function flushServerDaemonOutbox(daemonKey) {
    if (!daemonKey) return Promise.resolve()
    const next = (flushChain.get(daemonKey) || Promise.resolve())
      .then(() => flushOnce(daemonKey))
      .catch((e) => {
        // Reported, not rethrown: this runs from socket handlers and timers
        // that nobody awaits, so throwing here becomes an unhandled rejection
        // rather than a diagnosis. A failing flush means the ledger itself is
        // unreachable, which is worth seeing in the server log.
        log.error?.(`[server-daemon-outbox] flush failed for ${daemonKey}: ${e?.message || e}`)
      })
    flushChain.set(daemonKey, next)
    return next
  }

  async function flushOnce(daemonKey) {
    const dws = daemonConnections.get(daemonKey)
    if (!dws || dws.readyState !== 1) return
    const pending = await fleetStore.serverDaemonOutboxPendingForDaemon(daemonKey, 100)
    for (const row of pending) {
      if (serverDaemonOutboxInflight.has(row.id)) continue
      // Do not pile an unbounded replay behind a congested daemon socket. The
      // durable outbox keeps the remaining ordered rows for the next flush.
      if (!socketCanAcceptMore(dws)) {
        const timer = setTimeoutFn(() => flushServerDaemonOutbox(daemonKey), 25)
        timer?.unref?.()
        break
      }
      // Claimed before the first await in this iteration, so a flush that
      // started from another socket event cannot also claim this row.
      serverDaemonOutboxInflight.set(row.id, daemonKey)
      try {
        await fleetStore.serverDaemonOutboxMarkAttempt(row.id)
        dws.send(JSON.stringify(row.payload))
      } catch (e) {
        await fleetStore.serverDaemonOutboxMarkError(row.id, String(e?.message || e))
        serverDaemonOutboxInflight.delete(row.id)
        log.warn?.(`[server-daemon-outbox] send failed for ${daemonKey}:${row.type}: ${e.message}`)
        break
      }
    }
  }

  function clearServerDaemonOutboxInflightForDaemon(daemonKey) {
    for (const [outboxId, inflightDaemonKey] of serverDaemonOutboxInflight) {
      if (inflightDaemonKey === daemonKey) serverDaemonOutboxInflight.delete(outboxId)
    }
  }

  async function handleDaemonOutboxEnvelope(ws, msg, handleMessage, { onHandlerError = null, queueWaitMs = null, frameReceivedAtMs = null, frameReceivedMonoMs = null } = {}) {
    const type = msg?.type ?? null
    const outboxId = daemonOutboxId(msg)
    const attempt = msg?.[DAEMON_TRANSPORT_TRACE_FIELD]?.attempt
    const observedIds = outboxId && Number.isInteger(attempt) && attempt > 0
      ? { outboxId, operationId: msg.operation_id || null, attempt }
      : type === 'adopt-shadow-history-ref' && msg.id
        ? { requestId: msg.id, operationId: msg.operation_id || null }
        : null
    const transport = observedIds ? {
      ...observedIds,
      frameDecoded: { atMs: frameReceivedAtMs, monoMs: frameReceivedMonoMs },
      dispatchStarted: { atMs: Date.now(), monoMs: performanceNow() },
    } : null
    const observe = phase => {
      if (!transport) return
      transport[phase] = { atMs: Date.now(), monoMs: performanceNow() }
      recordTransportDiagnostic(type, outboxId, transport)
    }
    const diag = (kind, extra = {}) => {
      onDispatchDiag?.({ type, outboxId, kind, queueWaitMs, handlerMs: 0, markProcessedMs: 0, ...extra })
    }
    // The stall watch. Armed for the whole envelope and cleared in the
    // finally, so every return path disarms it. The re-arm schedules from
    // each firing, so reports land at afterMs, afterMs + everyMs, ... until
    // the envelope settles.
    const workStartedAt = performanceNow()
    let stallCount = 0
    let stallTimer = null
    const armStallTimer = delayMs => {
      if (!onStalledFrame) return
      stallTimer = setTimeoutFn(() => {
        stallCount += 1
        onStalledFrame({ type, outboxId, elapsedMs: performanceNow() - workStartedAt, count: stallCount })
        armStallTimer(stallWarnEveryMs)
      }, delayMs)
      stallTimer?.unref?.()
    }
    armStallTimer(stallWarnAfterMs)
    try {
      if (msg?.type === SERVER_DAEMON_OUTBOX_ACK_TYPE) {
        await ackServerDaemonOutboxMessage(msg)
        diag('server-daemon-outbox-ack')
        return { handled: true, kind: 'server-daemon-outbox-ack' }
      }
      if (msg?.type === SERVER_DAEMON_OUTBOX_ERROR_TYPE) {
        await errorServerDaemonOutboxMessage(msg)
        diag('server-daemon-outbox-error')
        return { handled: true, kind: 'server-daemon-outbox-error' }
      }
      observe('processedLookupStarted')
      const alreadyProcessed = await isProcessedDaemonOutboxMessage(msg)
      observe('processedLookupCompleted')
      if (alreadyProcessed) {
        await replayProcessedDaemonMessage?.(ws, msg)
        ackDaemonOutboxMessage(ws, msg, transport)
        diag('duplicate-daemon-outbox')
        return { handled: true, kind: 'duplicate-daemon-outbox' }
      }
      const handlerStartedAt = performanceNow()
      observe('handlerStarted')
      await handleMessage(ws, msg)
      const handlerMs = performanceNow() - handlerStartedAt
      observe('handlerCompleted')
      const markStartedAt = performanceNow()
      await markDaemonOutboxMessageProcessed(msg)
      const markProcessedMs = performanceNow() - markStartedAt
      observe('processedMarkCompleted')
      ackDaemonOutboxMessage(ws, msg, transport)
      diag('processed', { handlerMs, markProcessedMs })
      return { handled: true, kind: 'processed' }
    } catch (e) {
      observe('dispatchError')
      onHandlerError?.(e)
      errorDaemonOutboxMessage(ws, msg, e)
      diag('error', { error: e?.message || String(e) })
      return { handled: false, kind: 'error', error: e }
    } finally {
      if (stallTimer) clearTimeoutFn(stallTimer)
    }
  }

  return {
    handleDaemonOutboxEnvelope,
    isProcessedDaemonOutboxMessage,
    markDaemonOutboxMessageProcessed,
    ackDaemonOutboxMessage,
    errorDaemonOutboxMessage,
    enqueueDaemonMessage,
    ackServerDaemonOutboxMessage,
    errorServerDaemonOutboxMessage,
    flushServerDaemonOutbox,
    clearServerDaemonOutboxInflightForDaemon,
  }
}
