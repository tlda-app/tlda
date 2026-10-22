import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import { Worker, MessageChannel, isMainThread, parentPort } from 'node:worker_threads'
import { redactUrlCredentials } from '../shared/redact-url-credentials.mjs'

const execFile = promisify(execFileCallback)
const ERROR_FIELDS = ['name', 'message', 'stack', 'code', 'errno', 'syscall', 'path', 'spawnargs', 'killed', 'signal', 'stdout', 'stderr', 'cmd']
const ERROR_TYPES = { Error, TypeError, RangeError, SyntaxError }

// Copy only the visible bytes, not a pooled Buffer's unrelated backing bytes.
function encode(value) {
  return Buffer.isBuffer(value) ? { buffer: Uint8Array.from(value) } : { value }
}

function decode(value) {
  return value.buffer === undefined ? value.value : Buffer.from(value.buffer)
}

function encodeError(error) {
  return Object.fromEntries(ERROR_FIELDS.filter(key => key in error).map(key => [key, encode(error[key])]))
}

function decodeError(fields) {
  const values = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, decode(value)]))
  const Constructor = ERROR_TYPES[values.name] || Error
  return Object.assign(new Constructor(values.message), values)
}

if (!isMainThread) {
  parentPort.on('message', async ({ file, args, options, port }) => {
    let reply
    try {
      const result = await execFile(file, args, options)
      reply = { ok: true, stdout: encode(result.stdout), stderr: encode(result.stderr) }
    } catch (error) {
      reply = { ok: false, error: encodeError(error) }
    }
    try { port.postMessage(reply) } catch {
      // The owner already lost/closed this port. No replay or completion claim.
    } finally { port.close() }
  })
}

/** One daemon-owned execution boundary; Git/source decisions stay with callers. */
export function createDaemonGitExecutor({
  createWorker = () => new Worker(new URL('./git-executor.mjs', import.meta.url), { execArgv: [] }),
  createChannel = () => new MessageChannel(),
} = {}) {
  let worker = null
  let workerThreadId = null
  let failure = null
  let termination = null
  const lifetime = new AbortController()

  function fail(reason, detail = null) {
    if (failure) return
    failure = {
      reason, observedAt: new Date().toISOString(), threadId: workerThreadId,
      detail: detail == null ? null : redactUrlCredentials(String(detail)),
    }
    lifetime.abort(failure)
  }

  function unavailable(dispatched, observed = failure) {
    const effect = dispatched
      ? 'The invocation was dispatched; whether the child process completed is unknown.'
      : 'This invocation was not dispatched.'
    const error = new Error(`Daemon Git executor ${observed.reason}, observed ${observed.observedAt} (thread ${observed.threadId ?? 'not started'})`
      + `${observed.detail ? `: ${observed.detail}` : ''}. ${effect} No automatic replay or fallback was performed; further executor calls are refused.`)
    error.code = 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE'
    error.outcomeUnknown = dispatched
    error.observedAt = observed.observedAt
    error.workerThreadId = observed.threadId
    return error
  }

  function getWorker() {
    if (!worker) {
      try {
        worker = createWorker()
        workerThreadId = worker.threadId
        worker.on('error', error => fail('failed', error.message))
        worker.on('exit', code => fail('exited', `exit code ${code}`))
        worker.unref()
      } catch (error) { fail('could not start', error.message) }
    }
    return worker
  }

  function execute(file, args, options = {}) {
    return new Promise((resolve, reject) => {
      if (failure) { reject(unavailable(false)); return }
      const target = getWorker()
      if (failure) { reject(unavailable(false)); return }
      let port1, port2
      try { ({ port1, port2 } = createChannel()) } catch (error) { reject(error); return }
      let settled = false
      let dispatched = false
      const finish = (error, result) => {
        if (settled) return
        settled = true
        lifetime.signal.removeEventListener('abort', onAbort)
        port1.removeAllListeners()
        port1.close()
        if (!dispatched) port2.close()
        if (error) reject(error)
        else resolve(result)
      }
      const onAbort = () => finish(unavailable(dispatched))
      lifetime.signal.addEventListener('abort', onAbort, { once: true })
      port1.on('message', reply => {
        try {
          if (reply?.ok === true) finish(null, { stdout: decode(reply.stdout), stderr: decode(reply.stderr) })
          else if (reply?.ok === false && reply.error) finish(decodeError(reply.error))
          else fail('returned an invalid reply')
        } catch (error) { fail('returned an unreadable reply', error.message) }
      })
      port1.on('messageerror', error => fail('reply could not be decoded', error.message))
      port1.on('close', () => { if (!settled) fail('reply port closed before a result') })
      try {
        // Defaults belong to this invocation, not the worker's startup snapshot.
        const effective = { ...options, cwd: options.cwd ?? process.cwd(), env: options.env ?? { ...process.env } }
        dispatched = true
        target.postMessage({ file, args, options: effective, port: port2 }, [port2])
      } catch (error) {
        // Structured-clone failure occurs before dispatch and does not poison
        // a healthy executor or alter other invocations.
        error.outcomeUnknown = false
        dispatched = false
        finish(error)
      }
    })
  }

  function close(reason = 'shutdown') {
    if (termination) return termination
    fail('closed', reason)
    try { termination = worker ? worker.terminate() : Promise.resolve() }
    catch (error) { termination = Promise.reject(error) }
    return termination
  }

  return { execFile: execute, close }
}
