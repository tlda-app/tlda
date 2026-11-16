import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createRotatingAppender } from '../../shared/rotating-log.mjs'

// Error messages can contain URLs, credentials or remote response bodies.
// Keep protocol codes and a fingerprint for changed errors, never that text.
export function channelErrorFacts(error) {
  const status = Number(error?.status ?? error?.api_error?.code)
  const apiCode = Number(error?.api_error?.err_code)
  return {
    ...(Number.isFinite(status) ? { status } : {}),
    ...(Number.isFinite(apiCode) ? { api_code: apiCode } : {}),
    error_fingerprint: createHash('sha256').update(String(error?.message || error)).digest('hex'),
  }
}

export function createChannelDiagnostics({ directory, agentId, harness, pid = process.pid, parentPid = process.ppid, startedAt = new Date().toISOString() }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, `${startedAt.replaceAll(':', '-')}-${pid}.jsonl`)
  const identity = { agent_id: agentId || null, harness: harness || null, pid, parent_pid: parentPid, started_at: startedAt }
  const reportError = error => process.stderr.write(`[mcp-channel-log] write failed: ${error.code || 'unknown error'}\n`)
  const append = createRotatingAppender(file, { keep: 'all', onError: reportError })
  let pending = Promise.resolve()
  function line(event, detail) {
    // Only control-plane facts are admitted. In particular, no text, URL,
    // payload, stack or arbitrary error object can enter this file.
    const allowed = ['stream', 'consumer', 'status', 'api_code', 'error_fingerprint', 'retry_ms', 'code', 'reason']
    return JSON.stringify({ ...identity, at: new Date().toISOString(), event,
      ...Object.fromEntries(allowed.filter(key => detail[key] !== undefined).map(key => [key, detail[key]])),
    }) + '\n'
  }
  return {
    file,
    record(event, detail = {}) {
      const text = line(event, detail)
      pending = pending.then(() => append(text)).catch(reportError)
      return pending
    },
    flush() { return pending },
    exit(code, reason) {
      // Node's exit event cannot await an asynchronous writer.
      try { appendFileSync(file, line('process.exit', { code, reason }), { mode: 0o600 }) }
      catch (error) { reportError(error) }
    },
  }
}
