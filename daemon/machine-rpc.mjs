import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { rejectWsRequests, startWsRequest } from '../shared/fleet-transport.mjs'
import { createSourceTimingLog } from '../shared/source-timing-log.mjs'
import { redactUrlCredentials } from '../shared/redact-url-credentials.mjs'

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function rpcRequestFingerprint(msg) {
  const payload = {}
  for (const [key, value] of Object.entries(msg || {})) {
    if (key === 'type' || key === 'id') continue
    payload[key] = value
  }
  return createHash('sha256').update(canonicalJson(payload)).digest('hex')
}

export function canReplayIndeterminateRpc(msg) {
  return (msg?.op === 'materialize-attachment' && !!msg?.event_timestamp)
    || (msg?.op === 'send-key' && msg?.key === 'C-End')
}

export function createMachineRpc({
  sendMsg,
  getPid = () => process.pid,
  now = () => Date.now(),
  replayTtlMs = 2 * 60_000,
  replayLimit = 500,
  executionDbPath = null,
  isShuttingDown = () => false,
  log = console,
} = {}) {
  if (typeof sendMsg !== 'function') throw new Error('createMachineRpc requires sendMsg')
  const recordSourceTiming = createSourceTimingLog(log)

  let requestSeq = 0
  let lastMatchedReplyAt = null
  const maxExecutions = Math.max(0, Math.floor(Number(replayLimit) || 0))
  const pendingReplies = new Map()
  const handlers = new Map()
  const executions = new Map()
  const executionDb = executionDbPath ? new Database(executionDbPath) : null
  executionDb?.pragma('journal_mode = WAL')
  executionDb?.exec(`
    CREATE TABLE IF NOT EXISTS daemon_rpc_executions (
      request_id TEXT PRIMARY KEY,
      operation TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'terminal')),
      reply TEXT,
      updated_at INTEGER NOT NULL
    )
  `)
  const readPersistedExecution = executionDb?.prepare(
    'SELECT operation, fingerprint, status, reply FROM daemon_rpc_executions WHERE request_id = ?',
  )
  const beginPersistedExecution = executionDb?.prepare(`
    INSERT INTO daemon_rpc_executions (request_id, operation, fingerprint, status, reply, updated_at)
    VALUES (?, ?, ?, 'running', NULL, ?)
  `)
  const completePersistedExecution = executionDb?.prepare(`
    UPDATE daemon_rpc_executions
    SET status = 'terminal', reply = ?, updated_at = ?
    WHERE request_id = ?
  `)
  const restartPersistedExecution = executionDb?.prepare(`
    UPDATE daemon_rpc_executions
    SET updated_at = ?
    WHERE request_id = ? AND status = 'running'
  `)
  const prunePersistedExecutions = executionDb?.prepare(
    "DELETE FROM daemon_rpc_executions WHERE status = 'terminal' AND updated_at < ?",
  )

  function pruneExecutions() {
    const cutoff = now() - replayTtlMs
    prunePersistedExecutions?.run(cutoff)
    for (const [id, entry] of executions) {
      if (entry.settledAt != null && entry.settledAt < cutoff) executions.delete(id)
    }
  }

  function makeExecutionCapacity() {
    pruneExecutions()
    while (executions.size >= maxExecutions) {
      const oldestSettled = [...executions].find(([, entry]) => entry.settledAt != null)?.[0]
      if (oldestSettled == null) return false
      executions.delete(oldestSettled)
    }
    return true
  }

  function replyFor(identity, fields) {
    return {
      type: 'rpc-reply',
      id: identity.id,
      request_fingerprint: identity.fingerprint,
      ...fields,
    }
  }

  // The transport refuses a record the broker could never accept, such as a
  // reply carrying a source file over the broker's one-message limit (its
  // error code is 'broker-record-too-large', daemon/broker-transport.mjs).
  // The caller is answered with that refusal in place of the reply, so it
  // fails at once instead of waiting out its deadline.
  function sendReply(identity, reply) {
    try {
      return sendMsg(reply)
    } catch (e) {
      if (e?.code !== 'broker-record-too-large') throw e
      return sendMsg(replyFor(identity, { error: e.message, reason: 'reply-too-large' }))
    }
  }

  function register(entries) {
    for (const [op, handler] of Object.entries(entries || {})) {
      if (typeof handler !== 'function') throw new Error(`RPC handler for ${op} must be a function`)
      handlers.set(op, handler)
    }
  }

  async function handleRpc(msg) {
    const { id, op } = msg || {}
    if (!id) return
    const identity = { id, op, fingerprint: rpcRequestFingerprint(msg) }
    pruneExecutions()
    // This process's own record first. A running row in the persisted table
    // means "outcome unknown after a restart" only when no live execution
    // holds the id: a re-send arriving while the first is still running is
    // the same execution, and was answered as a restart that never happened.
    const existing = executions.get(id)
    if (existing) {
      if (existing.op !== op || existing.fingerprint !== identity.fingerprint) {
        sendReply(identity, replyFor(identity, { error: 'rpc request id reused with different operation or payload' }))
        return
      }
      sendReply(identity, existing.reply || await existing.promise)
      return
    }
    const persisted = readPersistedExecution?.get(id)
    let recoveringPersisted = false
    if (persisted) {
      if (persisted.operation !== op || persisted.fingerprint !== identity.fingerprint) {
        sendReply(identity, replyFor(identity, { error: 'rpc request id reused with different operation or payload' }))
        return
      }
      if (persisted.status === 'terminal' && persisted.reply) {
        sendReply(identity, JSON.parse(persisted.reply))
        return
      }
      if (!canReplayIndeterminateRpc(msg)) {
        sendReply(identity, replyFor(identity, {
          error: 'previous daemon RPC execution outcome is indeterminate after process restart; operation was not replayed',
          reason: 'indeterminate-after-restart',
        }))
        return
      }
      recoveringPersisted = true
    }
    // Shutdown closes new execution admission, not replay of an execution's
    // known result or the join with work this process already accepted.
    if (isShuttingDown()) {
      sendReply(identity, replyFor(identity, recoveringPersisted ? {
        error: 'previous daemon RPC execution outcome is indeterminate after process restart; operation was not replayed during shutdown',
        reason: 'indeterminate-after-restart',
      } : {
        error: 'Daemon is shutting down; request was not executed',
        reason: 'daemon-shutting-down',
      }))
      return
    }
    if (!makeExecutionCapacity()) {
      sendReply(identity, replyFor(identity, { error: 'daemon rpc execution capacity reached; request was not executed' }))
      return
    }
    const handler = handlers.get(op)
    if (!handler) {
      const reply = replyFor(identity, { error: `unknown op: ${op}` })
      executions.set(id, { ...identity, promise: Promise.resolve(reply), reply, settledAt: now() })
      sendReply(identity, reply)
      return
    }
    const entry = { ...identity, promise: null, reply: null, settledAt: null }
    if (recoveringPersisted) restartPersistedExecution?.run(now(), id)
    else beginPersistedExecution?.run(id, op, identity.fingerprint, now())
    entry.promise = Promise.resolve()
      .then(() => handler(msg))
      .then(
        result => replyFor(identity, { result }),
        e => replyFor(identity, { error: e.message || String(e) }),
      )
      .then(reply => {
        entry.reply = reply
        entry.settledAt = now()
        completePersistedExecution?.run(JSON.stringify(reply), entry.settledAt, id)
        if (recoveringPersisted) log.info(`[rpc] replay after restart op=${op} request_id=${id} outcome=${reply.error ? `failed: ${reply.error}` : 'success'}`)
        return reply
      })
    executions.set(id, entry)
    sendReply(identity, await entry.promise)
  }

  function handleReply(msg) {
    if (!msg?.id || !pendingReplies.has(msg.id)) return false
    const pending = pendingReplies.get(msg.id)
    // Upload-direction liveness for the send-stall watchdog: a matched reply
    // proves the request arrived and was answered. Replies for dead ids say
    // nothing and must not refresh it.
    lastMatchedReplyAt = now()
    if (msg.error) pending.reject(new Error(msg.error?.message || msg.error))
    else pending.resolve(msg.result)
    return true
  }

  function requestWithReply(obj, { timeoutMs = 15000, linkTiming = null } = {}) {
    const id = `daemon:${getPid()}:${++requestSeq}`
    const type = obj?.type || 'unknown'
    const deadlineAtUtc = new Date(Date.now() + timeoutMs).toISOString()
    const startedAt = linkTiming ? new Date().toISOString() : null
    const startedMono = linkTiming ? performance.now() : null
    // Keep diagnostics off the wire and out of request settlement. In
    // particular, return the original promise and never let emission throw.
    function record(phase, result, error, failed = false) {
      if (!linkTiming) return
      try {
        recordSourceTiming(linkTiming.kind, {
          phase, project: linkTiming.project, revision: linkTiming.revision,
          ref: linkTiming.ref, attempt: linkTiming.attempt, attempts: linkTiming.attempts,
          requestId: id, type, timeoutMs, deadlineAtUtc, startedAt,
          ...(phase === 'end' ? {
            endedAt: new Date().toISOString(), durationMs: performance.now() - startedMono,
            outcome: failed ? 'error' : result?.ok ? 'confirmed' : 'unconfirmed',
            ...(failed ? { error: redactUrlCredentials(error?.message || String(error)) } : {}),
          } : {}),
        })
      } catch { /* Timing cannot change the request's result or error. */ }
    }
    record('start')
    const request = startWsRequest({
      pending: pendingReplies,
      id,
      type,
      deadlineMs: timeoutMs,
      makeDeadlineError: () => new Error(`daemon request timed out: ${type} id=${id} deadlineAtUtc=${deadlineAtUtc} timedOutAtUtc=${new Date().toISOString()}`),
      makeSendError: () => new Error('daemon websocket is not connected'),
      send: () => sendMsg({ ...obj, id }),
    })
    if (linkTiming) request.then(result => record('end', result), error => record('end', undefined, error, true))
    return request
  }

  function clearPending(reason = 'machine RPC closed') {
    rejectWsRequests(pendingReplies, () => new Error(reason))
  }

  return {
    register,
    handleRpc,
    handleReply,
    requestWithReply,
    clearPending,
    pendingReplyCount: () => pendingReplies.size,
    lastMatchedReplyAt: () => lastMatchedReplyAt,
  }
}
