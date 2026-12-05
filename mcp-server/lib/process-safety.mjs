import fs from 'node:fs'

export const EXIT_LOG_PATH = '/tmp/fleet-mcp-exit.log'
// One rotation keeps the previous file as `<log>.1`; together they stay under
// twice this size however long a process misbehaves.
export const EXIT_LOG_MAX_BYTES = 5 * 1024 * 1024

export function appendExitLog(msg, { logPath = EXIT_LOG_PATH, maxBytes = EXIT_LOG_MAX_BYTES } = {}) {
  try {
    if (fs.statSync(logPath).size + Buffer.byteLength(msg) > maxBytes) fs.renameSync(logPath, `${logPath}.1`)
  } catch {
    // No log yet, or it cannot be rotated: append below decides.
  }
  try {
    fs.appendFileSync(logPath, msg)
  } catch {
    // Best effort: the exit log is a diagnostic, and a throw here would
    // re-enter the uncaught-exception handler this log exists to record.
  }
}

// The MCP process's lifetime is its client's. Exit on stdin end, a dead parent,
// SIGTERM/SIGHUP; log each exit to the exit log.
//
// A write to stdout or stderr after the client has gone fails with EPIPE. With
// no 'error' listener on the stream that failure arrives as an uncaught
// exception, and an exception handler that reports it on stderr fails the same
// way: one testing-release MCP process logged the same EPIPE stack about 2,300
// times a second until the exit log reached 2.37GB. A stream error is
// therefore the client having gone: log it once, never write to the stream
// again, and exit.
export function installProcessSafety({
  logPath = EXIT_LOG_PATH,
  maxBytes = EXIT_LOG_MAX_BYTES,
  recordExit = () => {},
  parentPid = process.ppid,
  parentCheckMs = 30000,
} = {}) {
  let processExitReason = 'process-exit'
  let streamsDead = false
  let exiting = false
  const log = msg => appendExitLog(msg, { logPath, maxBytes })
  const stamp = () => `[${new Date().toISOString()}] mcp PID ${process.pid}:`
  const report = msg => {
    if (!streamsDead) {
      try {
        process.stderr.write(msg)
      } catch {
        // A synchronous stream failure; the stream's 'error' listener exits.
      }
    }
    log(msg)
  }

  const exitForDeadStream = (stream, err) => {
    streamsDead = true
    if (exiting) return
    exiting = true
    processExitReason = `${stream}-${err?.code || 'error'}`
    log(`${stamp()} ${stream} write failed (${err?.code || err?.message || err}) — client gone, exiting\n`)
    process.exit(0)
  }
  process.stdout.on('error', err => exitForDeadStream('stdout', err))
  process.stderr.on('error', err => exitForDeadStream('stderr', err))

  process.on('unhandledRejection', (reason) => {
    if (streamsDead) return
    try {
      process.stderr.write(`[mcp] unhandled rejection (suppressed): ${reason?.message || reason}\n`)
    } catch {
      // A synchronous stream failure; the stream's 'error' listener exits.
    }
  })

  process.on('uncaughtException', (err) => {
    if (err?.code === 'EPIPE' || streamsDead) return exitForDeadStream(err?.syscall === 'write' ? 'stdio' : 'process', err)
    report(`${stamp()} uncaught exception: ${err?.message || err}\n${err?.stack || ''}\n`)
  })

  const exitWith = (reason, msg) => {
    processExitReason = reason
    report(msg)
    process.exit(0)
  }
  process.stdin.on('end', () => exitWith('stdin-end', `${stamp()} stdin end — parent closed pipe, exiting\n`))
  process.stdin.on('close', () => exitWith('stdin-close', `${stamp()} stdin close — exiting\n`))

  setInterval(() => {
    try {
      process.kill(parentPid, 0)
    } catch {
      exitWith('parent-exited', `${stamp()} parent ${parentPid} dead, exiting as orphan\n`)
    }
  }, parentCheckMs)

  for (const sig of ['SIGTERM', 'SIGHUP']) {
    process.on(sig, () => exitWith(sig, `${stamp()} received ${sig}, exiting\n`))
  }

  process.on('SIGINT', () => {
    if (streamsDead) return
    try {
      process.stderr.write(`${stamp()} received SIGINT, ignoring\n`)
    } catch {
      // A synchronous stream failure; the stream's 'error' listener exits.
    }
  })

  process.on('exit', (code) => {
    recordExit(code, processExitReason)
    log(`${stamp()} process.exit(${code}) — catch-all\n`)
  })
  process.on('beforeExit', (code) => report(`${stamp()} beforeExit(${code}) — event loop drained\n`))
}
