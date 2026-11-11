// The daemon <-> server link over the broker (docs/messaging-broker.md).
//
// Each daemon is a `connection` object shaped like the socket the handlers were
// written against (`_daemonKey`, `_machineId`, `_envName`, `readyState`,
// `send`), so the handlers and the routing code that look daemons up are
// unchanged. What changed is underneath:
//
//   daemon -> server, durable  up.<daemon>.<class>       stream UP, one server
//                                                        consumer per class,
//                                                        acknowledged after the
//                                                        handler ran
//   daemon -> server, state    status.<daemon>.<a>.<type> stream STATUS, newest
//                                                        per agent and type
//   daemon -> server, live     daemon-up.<daemon>        plain publish
//   server -> daemon           daemon-down.<daemon>      plain publish
//
// A daemon's identity comes from its subject, so a durable record replayed
// after a server restart still names the machine that sent it.
import { AckPolicy, DeliverPolicy } from '@nats-io/jetstream'
import { parseDurationMs } from '../../shared/inbox-attention.mjs'
import { DAEMON_UP_CLASSES, DAEMON_STREAMS, daemonKeyFromToken, daemonToken } from '../../shared/fleet-daemon-subjects.mjs'

// A record whose handler keeps throwing is retried with backoff, then dropped
// from the consumer with a log line naming it; it stays in the stream. Records
// of one class are handled one at a time, in order, so a failing one holds its
// class up while it retries: about a minute and a half at most.
export const UP_RETRY_DELAYS_MS = [1000, 5000, 30000, 60000]
export const UP_MAX_DELIVER = UP_RETRY_DELAYS_MS.length + 1

export function daemonStreamConfigs({ maxBytes, maxAge, duplicateWindow }) {
  const common = {
    storage: 'file',
    retention: 'limits',
    discard: 'old',
    max_bytes: maxBytes,
    max_age: parseDurationMs(maxAge) * 1e6,
    duplicate_window: parseDurationMs(duplicateWindow) * 1e6,
  }
  return [
    // A record stays until the server has handled it, and no longer: the
    // server's acknowledgement removes it (work-queue retention; each class has
    // its own consumer, and their subjects do not overlap). Full means refuse,
    // never drop: an unhandled record must not be discarded to make room. The
    // daemon keeps a refused record in its buffer, and the backfill that could
    // fill this pauses on that buffer's depth. A record given up on after its
    // retries moves to UP_FAILED.
    { ...common, name: DAEMON_STREAMS.up, subjects: ['up.*.*'], retention: 'workqueue', discard: 'new' },
    { ...common, name: DAEMON_STREAMS.status, subjects: ['status.*.*.*'], max_msgs_per_subject: 1 },
    // Records the server gave up on, each with its error and its UP sequence:
    // the evidence a work queue would otherwise delete on termination. Never
    // dropped to make room; a copy that cannot be stored leaves the record in UP.
    { ...common, name: DAEMON_STREAMS.failed, subjects: ['failed.*.*'], discard: 'new' },
  ]
}

export function serverConsumerConfigs({ maxDeliver = UP_MAX_DELIVER } = {}) {
  const base = {
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.All,
    ack_wait: 120e9,
    max_ack_pending: 1,
  }
  return [
    ...DAEMON_UP_CLASSES.map(cls => ({
      stream: DAEMON_STREAMS.up,
      config: { ...base, durable_name: `server_up_${cls}`, filter_subject: `up.*.${cls}`, max_deliver: maxDeliver },
    })),
    { stream: DAEMON_STREAMS.status, config: { ...base, durable_name: 'server_status', filter_subject: 'status.>', max_deliver: maxDeliver } },
  ]
}

// A goodbye takes an address offline only from the daemon accepted on it: the
// same boot and, once one was accepted, the same install. A refused daemon
// says goodbye as it exits, and one that copied the accepted boot from another
// install is not that daemon.
export function byeFromAccepted(connection, msg) {
  if (connection._bootId == null) return true
  if (String(msg?.boot_id) !== String(connection._bootId)) return false
  return !connection._installPath || msg?.install_path === connection._installPath
}

export function createDaemonConnection(daemonKey, publishDown, { now = Date.now, heartbeatTimeoutMs = 45_000 } = {}) {
  const [machineId, ...envParts] = String(daemonKey).split(':')
  // Every daemon on an address publishes on the same subjects. Which of them is
  // alive is told by the boot each hello and heartbeat names.
  const bootsHeard = new Map()
  return {
    _daemonKey: daemonKey,
    _machineId: machineId || null,
    _envName: envParts.join(':') || null,
    _wsSessionId: `broker-${daemonKey}`,
    _lastSeenMs: 0,
    readyState: 3,
    // What this daemon's latest heartbeat says the broker does with its
    // records: null while they are stored, else since when and why not.
    _brokerRefusal: null,
    _heardFrom(bootId) { if (bootId != null) bootsHeard.set(String(bootId), now()) },
    _heardHeartbeat(msg) {
      this._brokerRefusal = typeof msg?.publish_failing_since === 'string'
        ? { since: msg.publish_failing_since, error: msg.publish_error ?? null, held: msg.held ?? null }
        : null
    },
    /** Whether the daemon with this boot was heard within the heartbeat timeout. */
    heardBoot(bootId) {
      const at = bootsHeard.get(String(bootId))
      return at != null && now() - at <= heartbeatTimeoutMs
    },
    send(data) {
      if (this.readyState !== 1) return false
      publishDown(daemonKey, typeof data === 'string' ? data : JSON.stringify(data))
      return true
    },
    // Socket-shaped no-ops, for code that registers listeners on a connection.
    on() {}, off() {}, once() {},
  }
}

// The broker as /api/health reports it: off (not configured), connecting, up,
// or refusing -- connected, but a connected daemon's heartbeat says its records
// are not being stored. Connected alone is not up: on 2026-11-10 the broker
// refused every daemon record for 1 h 47 min while health read "up".
// A refusal counts once it has lasted this long. Under load a publish times
// out and goes through again seconds later (2026-11-11, Mini at load 60:
// failures cleared in 3-5 s and health flapped to "refusing"); a broken store
// does not recover (the 06:24 failure lasted 1 h 47 min). Both begin as
// timeouts, so duration is what tells them apart.
export const BROKER_REFUSAL_AFTER_MS = 60_000

export function brokerHealthState({ configured, connected, linked, connections, nowMs = Date.now() }) {
  if (!configured) return { broker: 'off' }
  if (!connected || !linked) return { broker: 'connecting' }
  const brokerRefusals = [...(connections?.values?.() || [])]
    .filter(connection => connection.readyState === 1 && connection._brokerRefusal
      && nowMs - Date.parse(connection._brokerRefusal.since) >= BROKER_REFUSAL_AFTER_MS)
    .map(connection => ({ daemon: connection._daemonKey, ...connection._brokerRefusal }))
  return brokerRefusals.length ? { broker: 'refusing', brokerRefusals } : { broker: 'up' }
}

/**
 * Starts the link. `handle(connection, message)` is the daemon message handler;
 * `onGone(connection, reason)` runs when a daemon stops being heard from.
 */
/**
 * `onHeard(connection)` runs when a daemon is heard after a silence (or for the
 * first time): a server that restarted while the broker stayed up has no hello
 * from a daemon whose connection never dropped, and asks for one there.
 */
export async function startDaemonBrokerLink({ nc, js, jsm, handle, onGone, onHeard = () => {}, config, log = console, heartbeatTimeoutMs = 45_000, now = Date.now, retryDelaysMs = UP_RETRY_DELAYS_MS }) {
  for (const stream of daemonStreamConfigs(config)) {
    try { await jsm.streams.info(stream.name); await jsm.streams.update(stream.name, stream) }
    catch (error) { if (error?.status !== 404) throw error; await jsm.streams.add(stream) }
  }
  for (const { stream, config: consumer } of serverConsumerConfigs({ maxDeliver: retryDelaysMs.length + 1 })) await jsm.consumers.add(stream, consumer)

  const connections = new Map()
  const publishDown = (daemonKey, data) => nc.publish(`daemon-down.${daemonToken(daemonKey)}`, data)
  const connectionFor = token => {
    const daemonKey = daemonKeyFromToken(token)
    let connection = connections.get(daemonKey)
    if (!connection) {
      connection = createDaemonConnection(daemonKey, publishDown, { now, heartbeatTimeoutMs })
      connections.set(daemonKey, connection)
    }
    return connection
  }
  const touch = (connection, type) => {
    connection._lastSeenMs = now()
    if (connection.readyState === 1) return
    connection.readyState = 1
    // A hello is the daemon introducing itself; asking it for one would run the
    // welcome twice.
    if (type === 'daemon-hello') return
    Promise.resolve(onHeard(connection)).catch(error => log.error?.(`[daemon-link] ${connection._daemonKey} heard handler failed: ${error?.message || error}`))
  }
  const gone = (connection, reason) => {
    if (connection.readyState !== 1) return
    connection.readyState = 3
    Promise.resolve(onGone(connection, reason)).catch(error => log.error?.(`[daemon-link] ${connection._daemonKey} gone handler failed: ${error?.message || error}`))
  }
  let stopped = false

  // Live frames: handled in arrival order per daemon, never behind the
  // durable consumers.
  const liveChains = new Map()
  const live = nc.subscribe('daemon-up.*')
  void (async () => {
    for await (const m of live) {
      const token = m.subject.slice('daemon-up.'.length)
      const connection = connectionFor(token)
      let msg
      try { msg = m.json() } catch { continue }
      // A goodbye takes the address offline only from the daemon that holds it:
      // a refused daemon on the same address says goodbye as it exits too.
      if (msg?.type === 'daemon-bye') {
        if (byeFromAccepted(connection, msg)) gone(connection, 'daemon-bye')
        continue
      }
      connection._heardFrom(msg?.boot_id)
      touch(connection, msg?.type)
      if (msg?.type === 'daemon-heartbeat') {
        connection._heardHeartbeat(msg)
        continue
      }
      const chain = (liveChains.get(connection._daemonKey) || Promise.resolve())
        .then(() => handle(connection, msg))
        .catch(error => log.error?.(`[daemon-link] ${connection._daemonKey} ${msg?.type}: ${error?.message || error}`))
      liveChains.set(connection._daemonKey, chain)
    }
  })()

  // A record whose handler failed every attempt. A state is superseded by the
  // next one, so it is dropped. A record is copied to UP_FAILED first and
  // removed from UP only once the copy is stored; if it cannot be stored, it is
  // left unacknowledged in UP and stays there.
  const giveUp = async (stream, m, msg, connection, attempt, error) => {
    const what = `${msg?.type} from ${connection._daemonKey} after ${attempt} attempts (stream ${stream} seq ${m.seq})`
    if (stream !== DAEMON_STREAMS.up) {
      log.error?.(`[daemon-link] gave up on ${what}: ${error?.message || error}`)
      m.term()
      return
    }
    try {
      const failed = await js.publish(`failed.${m.subject.slice('up.'.length)}`, JSON.stringify({
        up_seq: m.seq, subject: m.subject, attempts: attempt, error: String(error?.message || error), failed_at: new Date(now()).toISOString(), record: msg,
      }), { msgID: `up-failed:${m.seq}` })
      log.error?.(`[daemon-link] gave up on ${what}; kept as ${DAEMON_STREAMS.failed} seq ${failed.seq}: ${error?.message || error}`)
      m.term()
    } catch (copyError) {
      log.error?.(`[daemon-link] gave up on ${what}; it stays in ${stream} (could not keep it in ${DAEMON_STREAMS.failed}: ${copyError?.message || copyError}): ${error?.message || error}`)
    }
  }

  // Durable and state records: one consumer each, in order, acknowledged once
  // the handler has run.
  const consumeLoop = async (stream, durable, prefixLength) => {
    while (!stopped) {
      try {
        const consumer = await js.consumers.get(stream, durable)
        const messages = await consumer.consume({ max_messages: 1 })
        for await (const m of messages) {
          const token = m.subject.slice(prefixLength).split('.')[0]
          const connection = connectionFor(token)
          let msg
          try { msg = m.json() } catch { m.term(); continue }
          try {
            await handle(connection, msg)
            m.ack()
          } catch (error) {
            const attempt = m.info?.deliveryCount || 1
            if (attempt >= retryDelaysMs.length + 1) {
              await giveUp(stream, m, msg, connection, attempt, error)
            } else {
              const delayMs = retryDelaysMs[attempt - 1]
              log.warn?.(`[daemon-link] ${msg?.type} from ${connection._daemonKey} failed (attempt ${attempt}); retrying in ${delayMs}ms: ${error?.message || error}`)
              m.nak(delayMs)
            }
          }
          if (stopped) break
        }
      } catch (error) {
        if (stopped) return
        log.error?.(`[daemon-link] ${durable}: ${error?.message || error}`)
        await new Promise(resolve => setTimeout(resolve, 1000).unref?.())
      }
    }
  }
  for (const cls of DAEMON_UP_CLASSES) void consumeLoop(DAEMON_STREAMS.up, `server_up_${cls}`, 'up.'.length)
  void consumeLoop(DAEMON_STREAMS.status, 'server_status', 'status.'.length)

  // While this server's own connection to the broker is down, no daemon can be
  // reached, and the first frames after it is back would be published before a
  // daemon has reconnected and subscribed again -- a plain publish nobody gets,
  // which an RPC then waits out for its whole attempt. So every daemon is gone
  // until it is heard again: its reconnect says hello.
  void (async () => {
    for await (const status of nc.status()) {
      if (status.type !== 'disconnect') continue
      for (const connection of connections.values()) gone(connection, 'broker-disconnected')
    }
  })().catch(error => log.error?.(`[daemon-link] broker status watch ended: ${error?.message || error}`))

  const sweep = setInterval(() => {
    const cutoff = now() - heartbeatTimeoutMs
    for (const connection of connections.values()) {
      if (connection.readyState === 1 && connection._lastSeenMs < cutoff) gone(connection, 'heartbeat-timeout')
    }
  }, Math.max(1000, Math.floor(heartbeatTimeoutMs / 5)))
  sweep.unref?.()

  return {
    connections,
    /** Send to every daemon heard from recently. */
    broadcast(data) {
      for (const connection of connections.values()) connection.send(data)
    },
    stop() {
      stopped = true
      clearInterval(sweep)
      live.unsubscribe()
    },
  }
}
