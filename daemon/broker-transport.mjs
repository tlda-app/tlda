// The daemon's link to the server, over the broker (docs/messaging-broker.md).
//
// Durable and state records go through a small on-disk buffer: written, then
// published in order, then deleted once the broker has stored them. That is
// the whole of the daemon's retry machinery -- the broker keeps a record until
// the server has handled it, and a resend carries the same message id, so it
// is stored once. Live frames are published while connected and otherwise not
// at all; their callers own their own timeouts.
//
// Frames from the server arrive on this daemon's own subject.
import Database from 'better-sqlite3'
import { daemonRoute } from './delivery-policy.mjs'
import { downSubject, liveSubject, statusSubject, upSubject } from '../shared/fleet-daemon-subjects.mjs'
import { brokerWebSocketFactory } from '../shared/broker-websocket.mjs'

export const HEARTBEAT_INTERVAL_MS = 15_000
// Backfill pauses while this many records wait to be published (the broker is
// unreachable, or the UP stream is full), and resumes below the second number.
export const BUFFER_BACKPRESSURE_PAUSE_AT = 5000
export const BUFFER_BACKPRESSURE_RESUME_AT = 1000
// Publishes in flight at once. Each publish waits for the broker's ack, a
// round trip that from another machine goes through the server's /nats. A
// strictly sequential flush paid that once per record, so a reply to the
// server waited out every record ahead of it: at the 6.6 records/s drain
// observed on 2026-10-26 (Mini daemon, iMac broker), 100 records ahead is 15s,
// past the 10s a tool call allows.
export const PUBLISH_WINDOW = 32
// The bytes a window may carry, so that one window is acknowledged inside the
// ack timeout over the slowest link a daemon has. On 2026-11-11 the Mini's
// uplink to the iMac's broker measured 45 KB/s (5 MB in 111 s), and a window
// of 32 search-index records of up to 144 KB each, about 4.6 MB, timed out on
// every attempt for hours. 128 KB is about 3 s at that rate, under a third of
// the timeout. A single row larger than this is published as a window of one.
export const PUBLISH_WINDOW_BYTES = 128 * 1024
// How long a window's acknowledgements may take, stated here rather than left
// to the client's default of 5 s.
export const ACK_TIMEOUT_MS = 10_000
// The slowest rate a window's timeout allows for. A window within the byte
// bound gets ACK_TIMEOUT_MS; a single row larger than the bound gets time for
// its size at this rate, so it is sent and stored rather than held forever or
// dropped. 20 KB/s is under half the slowest uplink measured.
export const ACK_FLOOR_BYTES_PER_SECOND = 20 * 1024

// JetStream's refusal of a publish whose expected last message id is not the
// stream's last (nats-server JSStreamWrongLastMsgIDErr).
const WRONG_LAST_MSG_ID = 10070

// The most one message may carry: nats-server's default max_payload, used
// until the connected broker announces its own. The client refuses a larger
// publish before sending it, and that refusal is not a timeout, so a buffered
// record over the limit would sit at the head of the buffer, retried forever,
// with every record behind it. The headers each publish carries (its
// duplicate-check id and the expected last id) count toward the limit too;
// HEADER_ALLOWANCE_BYTES covers them.
export const DEFAULT_BROKER_MAX_PAYLOAD = 1024 * 1024
const HEADER_ALLOWANCE_BYTES = 1024

// Thrown by send() for a durable record the broker could never accept. The
// record is not buffered; the caller learns at once that it did not go.
export const RECORD_TOO_LARGE = 'broker-record-too-large'

// The stream a subject is stored in: up.* in UP, status.* in STATUS.
function streamOf(subject) {
  return subject.slice(0, subject.indexOf('.'))
}

async function loadNatsClient() {
  const [core, { jetstream }] = await Promise.all([import('@nats-io/nats-core'), import('@nats-io/jetstream')])
  return { wsconnect: core.wsconnect, jetstream, TimeoutError: core.TimeoutError }
}

export function brokerUrlForServer(serverUrl, token) {
  const url = new URL('/nats', String(serverUrl).replace(/^http/, 'ws'))
  if (token) url.searchParams.set('token', token)
  return url.toString()
}

export class BrokerBuffer {
  constructor(file) {
    this.db = new Database(file)
    this.db.pragma('journal_mode = WAL')
    this.db.exec(`CREATE TABLE IF NOT EXISTS broker_buffer (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT NOT NULL,
      msg_id TEXT,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`)
    // `state` marks a record whose subject keeps only its newest value. The
    // caller passes it from the route the delivery policy already computes;
    // the buffer itself knows nothing about what state means.
    if (!this.db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get('broker_buffer', 'state')) {
      this.db.exec('ALTER TABLE broker_buffer ADD COLUMN state INTEGER NOT NULL DEFAULT 0')
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_broker_buffer_state_subject ON broker_buffer(state, subject)')
    this._insert = this.db.prepare('INSERT INTO broker_buffer (subject, msg_id, payload, created_at, state) VALUES (?, ?, ?, ?, ?)')
    // Replies first, then everything else in the order it was written. A reply
    // is what a caller is waiting on, and the server handles replies in their
    // own class, so holding one behind activity gains nothing: on 2026-11-11 a
    // deploy's backlog held hibernate replies for 36-43 s, and Todd reported
    // orders that had been carried out as unknown.
    this._head = this.db.prepare(`SELECT id, subject, msg_id, payload, created_at FROM broker_buffer
      ORDER BY subject LIKE 'up.%.control' DESC, id LIMIT ?`)
    this._delete = this.db.prepare('DELETE FROM broker_buffer WHERE id = ?')
    this._count = this.db.prepare('SELECT COUNT(*) AS c FROM broker_buffer')
    // Every state record a newer one on its own subject has replaced. Both
    // ends already keep only the newest: the STATUS stream is configured
    // max_msgs_per_subject = 1, so the broker discards the earlier record as
    // the later one arrives, and daemon/delivery-policy.mjs says of
    // STATE_TYPES that "every one but the newest per agent is superseded
    // before anything reads it". Carrying the earlier copy spends the one
    // publish pipeline on a record its destination throws away while real
    // events and replies to the server wait behind it: measured on
    // mini:testing, 2026-10-30, 1,547 of 2,826 waiting records were such
    // copies, one subject holding 161 of them.
    //
    // Nothing else deletes a row, and this deletes only a record already
    // replaced -- never an event, which is why being wrong about whether a
    // row's publish is in flight cannot destroy anything anyone would read.
    this._collapseState = this.db.prepare(`
      DELETE FROM broker_buffer
      WHERE state = 1
        AND id NOT IN (SELECT MAX(id) FROM broker_buffer WHERE state = 1 GROUP BY subject)
    `)
  }
  add(subject, msgId, payload, { state = false } = {}) { this._insert.run(subject, msgId, payload, Date.now(), state ? 1 : 0) }
  /** Drop every state record a newer one on its subject has replaced. */
  collapseState() { return this._collapseState.run().changes }
  head(limit = 100) { return this._head.all(limit) }
  remove(id) { this._delete.run(id) }
  depth() { return this._count.get().c }
  close() { this.db.close() }
}

export function createDaemonBrokerTransport({
  serverUrl,
  token,
  daemonKey,
  bufferFile,
  onFrame,
  onConnected = () => {},
  onDisconnected = () => {},
  log = console,
  loadClient = loadNatsClient,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  // Named in every heartbeat: every daemon on an address shares its subjects,
  // so the server tells them apart by boot.
  bootId = null,
  // Named in the goodbye with the boot: another install can carry the same
  // boot, and its goodbye must not take this daemon off the address.
  installPath = null,
  publishWindow = PUBLISH_WINDOW,
  publishWindowBytes = PUBLISH_WINDOW_BYTES,
  ackTimeoutMs = ACK_TIMEOUT_MS,
  // While publishes keep failing, the warning is repeated this often with how
  // long and how much is held. Said only once, a stall that lasts hours (the
  // broker's store broken on a full disk, 2026-11-09) left one line at its
  // start and nothing after, while every activity event waited behind it.
  stalledReminderMs = 60_000,
}) {
  const buffer = new BrokerBuffer(bufferFile)
  const url = brokerUrlForServer(serverUrl, token)
  const redacted = url.replace(/token=[^&]+/, 'token=***')
  let nc = null
  let js = null
  let connected = false
  let flushing = null
  let heartbeat = null
  let closed = false
  // A failed publish (stream not there yet, stream full, broker gone) is
  // retried on its own, backing off, as well as on the next record or reconnect.
  let retryTimer = null
  let retryDelayMs = 1000
  let lastPublishError = null
  let failingSinceMs = null
  let lastWarnedAtMs = 0
  // Set while the connection drains what a timed-out window already wrote to
  // it; nothing is published until it settles (see flush).
  let draining = null
  // The client's own timeout class, kept from the loaded module: a timeout is
  // told apart from a refusal by type, never by the wording of its message.
  let timeoutError = null

  function subjectFor(message) {
    const route = daemonRoute(message)
    if (route.kind === 'durable') return { durable: true, subject: upSubject(daemonKey, route.cls) }
    if (route.kind === 'state') return { durable: true, state: true, subject: statusSubject(daemonKey, route.key, message.type) }
    return { durable: false, subject: liveSubject(daemonKey) }
  }

  // The broker's duplicate check id for a row. A record with an operation id
  // keeps it; any other is named by its row, which is fixed once written. A row
  // the broker stored but whose ack never came is published again on retry
  // with the same id, and stored once.
  function dedupeId(row) {
    return row.msg_id || `${daemonKey}:${row.created_at}:${row.id}`
  }

  // The heartbeat is a plain publish, outside the store a record goes to, so it
  // still arrives while the broker refuses to store. It says so: on 2026-11-10
  // the store refused every record for 1 h 47 min while heartbeats kept the
  // server reading the broker as up.
  //
  // It shares the connection with the window, so it waits behind at most one
  // window's bytes: about 3 s at the slowest uplink measured, against the
  // server's 45 s heartbeat timeout. That holds because a timed-out window is
  // not republished until the connection has drained (see flush).
  function heartbeatFrame() {
    return {
      type: 'daemon-heartbeat',
      ...(bootId != null ? { boot_id: bootId } : {}),
      ...(failingSinceMs !== null ? {
        publish_failing_since: new Date(failingSinceMs).toISOString(),
        publish_error: lastPublishError,
        held: buffer.depth(),
      } : {}),
    }
  }

  // Publish the buffer in order; stop at the first failure and leave the rest
  // for the next attempt (reconnect, or the next record).
  //
  // Up to `publishWindow` publishes, and at most `publishWindowBytes` of
  // payload, are in flight at once, on the one connection, so the broker
  // receives them in buffer order. A window holds consecutive rows bound for
  // one stream, and always at least one row. Every row after the first is stored
  // only if the stream's last stored record is the row before it, so a row the
  // broker refuses (UP full, say, with space freed a moment later) takes every
  // later row in the window down with it, and nothing is stored ahead of an
  // earlier row. The first row needs no condition: everything before it is
  // acknowledged. Rows leave the buffer strictly in order as their acks come
  // back; on a failure that row and every later one stay. A row the broker
  // already holds, its ack lost, is answered as a duplicate before the
  // condition is checked, so the retry goes through.
  //
  // A record another publisher (another machine's daemon) stores between two
  // rows fails the condition too. That costs a window, not order: a new
  // window starts at the refused row at once.
  //
  // A window whose acknowledgement timed out is not published again until the
  // connection has delivered what it already wrote. Republished at once, it
  // went into the socket behind its own unsent bytes, and every record that
  // arrived meanwhile started another copy; on 2026-11-11 the heartbeat, which
  // shares the connection, then waited behind all of it and the server dropped
  // the daemon. The connection's flush is answered only after everything
  // written before it has reached the broker, and is refused if the connection
  // drops, so the wait cannot outlast the connection.
  function flush() {
    if (draining) return draining
    if (flushing || !connected) return flushing
    // Started on the next tick, so `flushing` is set before the body can finish
    // and clear it: run synchronously, an empty buffer cleared it first and the
    // assignment then left a settled promise behind that stopped every later
    // flush.
    flushing = Promise.resolve().then(async () => {
      // What the window being published holds, for the failure line.
      let window = null
      try {
        for (;;) {
          // Before choosing what to send: drop the state records a newer one
          // has already replaced. This is the only deletion that happens
          // outside an acknowledgement, and the write path performs none, so
          // there is no in-flight row to protect and no window to reason
          // across (pic-route-reviewer, 10005652 and 10006427).
          buffer.collapseState()
          const head = buffer.head(publishWindow)
          if (!head.length || !connected) return
          const stream = streamOf(head[0].subject)
          const rows = []
          let bytes = 0
          let largest = null
          for (const row of head) {
            if (streamOf(row.subject) !== stream) break
            const size = Buffer.byteLength(row.payload)
            if (rows.length > 0 && bytes + size > publishWindowBytes) break
            rows.push(row)
            bytes += size
            if (!largest || size > largest.size) largest = { size, row }
          }
          const timeoutMs = Math.max(ackTimeoutMs, Math.ceil(bytes / ACK_FLOOR_BYTES_PER_SECOND * 1000))
          window = { count: rows.length, bytes, largest, timeoutMs, startedAtMs: Date.now() }
          const acks = rows.map((row, i) => js.publish(row.subject, row.payload, {
            msgID: dedupeId(row),
            timeout: timeoutMs,
            ...(i > 0 ? { expect: { lastMsgID: dedupeId(rows[i - 1]) } } : {}),
          }))
          // Settled either way, so a rejection after the first failure is not
          // left unhandled.
          for (const ack of acks) ack.catch(() => {})
          for (let i = 0; i < rows.length; i++) {
            try {
              await acks[i]
            } catch (error) {
              if (i > 0 && error?.code === WRONG_LAST_MSG_ID) break
              throw error
            }
            buffer.remove(rows[i].id)
            retryDelayMs = 1000
            if (failingSinceMs !== null) log.info?.(`[broker] publishing again after ${Math.round((Date.now() - failingSinceMs) / 1000)}s of failures`)
            lastPublishError = null
            failingSinceMs = null
          }
        }
      } catch (error) {
        const message = error?.message || String(error)
        // A backoff doubling to 30s is right for a broker that is not there:
        // retrying hard against a refusal helps nobody. It is wrong for an
        // acknowledgement that did not arrive in time, which says the round
        // trip was slow, not that the broker is unavailable -- and the daemon
        // keeps receiving records through the wait, so every one of them
        // leaves more to do than before. Measured on mini:testing,
        // 2026-10-30, with records arriving at 4.8/s and draining at 4.3/s:
        // held records went 93, 520, 762, 2,150 across four of these, every
        // one of them a timeout. Republishing is safe at any time because
        // each row carries its own duplicate-check id, so a row the broker
        // already stored is answered as a duplicate.
        const slowAck = timeoutError ? error instanceof timeoutError : false
        // Said when the reason changes, and again every `stalledReminderMs`
        // while it lasts -- not once per attempt, and not once for good.
        const nowMs = Date.now()
        failingSinceMs ??= nowMs
        if (message !== lastPublishError || nowMs - lastWarnedAtMs >= stalledReminderMs) {
          const forSeconds = Math.round((nowMs - failingSinceMs) / 1000)
          const retry = slowAck ? 'retrying once the connection has delivered what it holds' : `retrying in ${retryDelayMs}ms`
          log.warn?.(`[broker] publish failed${forSeconds ? ` for ${forSeconds}s` : ''}, ${buffer.depth()} record(s) held; ${describeWindow(window, nowMs)}; ${retry}: ${message}`)
          lastWarnedAtMs = nowMs
        }
        lastPublishError = message
        if (closed) return
        if (slowAck) {
          // Refused when the connection drops, which the reconnect handles.
          draining = nc.flush().catch(() => {}).finally(() => { draining = null; if (!closed) void flush() })
        } else if (!retryTimer) {
          retryTimer = setTimeout(() => { retryTimer = null; void flush() }, retryDelayMs)
          retryTimer.unref?.()
          retryDelayMs = Math.min(retryDelayMs * 2, 30_000)
        }
      } finally {
        flushing = null
      }
    })
    return flushing
  }

  // The window a failure happened in: what the daemon chose to send and how
  // long it waited, so the line itself says whether the window was too big
  // for the link.
  function describeWindow(window, nowMs) {
    if (!window) return 'no window published'
    const { count, bytes, largest, timeoutMs, startedAtMs } = window
    const kb = n => `${(n / 1024).toFixed(1)} KB`
    // Every payload is this transport's own JSON.stringify of a message.
    const type = JSON.parse(largest.row.payload).type
    const elapsed = ((nowMs - startedAtMs) / 1000).toFixed(1)
    return `window ${count} record(s), ${kb(bytes)}, largest ${kb(largest.size)} on ${largest.row.subject}${type ? ` (${type})` : ''}; ${elapsed}s elapsed of a ${(timeoutMs / 1000).toFixed(1)}s ack timeout`
  }

  return {
    /**
     * True when the message was buffered (durable) or published (live). A
     * durable record over the broker's limit is refused with an error whose
     * code is RECORD_TOO_LARGE, and nothing is buffered.
     */
    send(message) {
      const { durable, state, subject } = subjectFor(message)
      const payload = JSON.stringify(message)
      if (durable) {
        const bytes = Buffer.byteLength(payload)
        const limit = (nc?.info?.max_payload || DEFAULT_BROKER_MAX_PAYLOAD) - HEADER_ALLOWANCE_BYTES
        if (bytes > limit) {
          const error = new Error(`${message?.type || 'record'} of ${bytes} bytes on ${subject} exceeds the ${limit} bytes the broker's limit leaves for one record; not sent`)
          error.code = RECORD_TOO_LARGE
          log.warn?.(`[broker] refused: ${error.message}`)
          throw error
        }
        buffer.add(subject, message.operation_id || null, payload, { state })
        void flush()
        return true
      }
      if (!connected) return false
      nc.publish(subject, payload)
      return true
    },
    get connected() { return connected },
    // Whether the link can carry what the daemon sends now. Quiet is healthy;
    // records held behind a failing publish are not.
    inspect() {
      const observedAtMs = Date.now()
      if (!connected) return { usable: false, reason: 'transport-disconnected', observedAtMs }
      if (lastPublishError) return { usable: false, reason: 'transport-send-stalled', observedAtMs, pending: buffer.depth(), error: lastPublishError, failingSinceMs }
      return { usable: true, reason: 'transport-usable', observedAtMs, pending: buffer.depth() }
    },
    bufferDepth() { return buffer.depth() },
    /** The oldest `limit` records waiting to be published. */
    buffered(limit = 100) { return buffer.head(limit) },
    flush,
    async start() {
      const { wsconnect, jetstream, TimeoutError } = await loadClient()
      timeoutError = TimeoutError || null
      // The first connection is retried here rather than inside the client, so
      // a daemon that cannot reach the broker says why (refused, TLS, 401 from
      // /nats) instead of waiting in silence. Said once per distinct reason.
      let lastError = null
      for (let attempt = 1; ; attempt++) {
        if (closed) return
        try {
          nc = await wsconnect({ servers: url, name: `tlda-daemon ${daemonKey}`, maxReconnectAttempts: -1, reconnectTimeWait: 2000, wsFactory: brokerWebSocketFactory })
          break
        } catch (error) {
          if (closed) throw error
          const message = error?.message || String(error)
          const delayMs = Math.min(1000 * 2 ** Math.min(attempt - 1, 5), 30_000)
          if (message !== lastError) log.warn?.(`[broker] cannot reach ${redacted} (attempt ${attempt}): ${message}; retrying every ${Math.round(delayMs / 1000)}s up to 30s`)
          lastError = message
          await new Promise(resolve => setTimeout(resolve, delayMs))
        }
      }
      js = jetstream(nc)
      log.info?.(`[broker] connected to ${redacted} as ${daemonKey}`)
      const frames = nc.subscribe(downSubject(daemonKey))
      void (async () => {
        for await (const m of frames) {
          let msg
          try { msg = m.json() } catch { continue }
          // Started in arrival order and not awaited, as the WebSocket delivered
          // them: a handler may be waiting on a later frame (a reply to a
          // request it made), which must not queue behind it.
          void Promise.resolve().then(() => onFrame(msg)).catch(error => log.error?.(`[broker] handling ${msg?.type} failed: ${error?.message || error}`))
        }
      })()
      void (async () => {
        for await (const status of nc.status()) {
          if (status.type === 'disconnect') {
            // Only a connection that was up is lost: a failed reconnect attempt
            // holds no connection state to tear down.
            if (!connected) continue
            connected = false
            onDisconnected(status.type)
          } else if (status.type === 'reconnect') {
            // @nats-io/nats-core's prepare() attaches a dialLoop().then(dispatch 'reconnect')
            // listener on every failed dial attempt, so N failed attempts during a server
            // restart emit N 'reconnect' events at once when the connection finally succeeds.
            if (connected) continue
            connected = true
            onConnected({ reconnect: true })
            void flush()
          }
        }
      })()
      connected = true
      heartbeat = setInterval(() => {
        if (connected) nc.publish(liveSubject(daemonKey), JSON.stringify(heartbeatFrame()))
      }, heartbeatIntervalMs)
      heartbeat.unref?.()
      onConnected({ reconnect: false })
      void flush()
    },
    async close() {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      clearTimeout(retryTimer)
      if (nc && connected) {
        nc.publish(liveSubject(daemonKey), JSON.stringify({ type: 'daemon-bye', ...(bootId != null ? { boot_id: bootId } : {}), ...(installPath ? { install_path: installPath } : {}) }))
        // At most a second: a broker that has gone away never confirms.
        await Promise.race([nc.flush().catch(() => {}), new Promise(resolve => setTimeout(resolve, 1000))])
      }
      // Bounded too: closing a connection that is mid-reconnect to a broker
      // that is gone does not settle.
      if (nc) await Promise.race([nc.close().catch(() => {}), new Promise(resolve => setTimeout(resolve, 1000))])
      buffer.close()
    },
  }
}
