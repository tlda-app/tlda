#!/usr/bin/env node
// Inbound notice listener for a Muse Code cloud worker container.
//
// Why this exists:
//   - Claude cloud workers are woken by the tlda server running
//     `claude -p --cloud <session_id>` on the server host.
//   - Muse Code has no server-side `--cloud <session_id>` CLI flag. Instead, a
//     Muse cloud worker runs inside a tailnet-connected container where `muse`
//     (or `muse serve` via MSP bridge.sock) holds the live session.
//   - When the tlda server publishes a notification for this worker on the
//     broker (`/nats`, JetStream `agent.inbox.<agentId>.{urgent,ordinary}`),
//     this listener consumes it via `createBrokerInbox`, deduplicates by
//     `event_ids`, and dispatches a follow-up turn into the active local Muse
//     session over the local MSP Unix domain socket (`bridge.sock`).
//
// Modes:
//   1. `--serve` (default when no `--stdin` or `--dry-run` is given):
//      Connects to `/nats` on `TLDA_FLEET_SERVER` via `createBrokerInbox` and
//      dispatches each arriving urgent or ordinary notice into the local Muse
//      session over `bridge.sock`.
//   2. `--stdin`:
//      Reads one newline-delimited JSON notice per line from stdin, validates
//      and deduplicates it, and dispatches (or dry-runs with `--dry-run`).
//   3. `--dry-run`:
//      Validates and records notices without opening `/nats` or `bridge.sock`.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { brokerSocketUrl, createBrokerInbox } from '../../mcp-server/lib/broker-inbox.mjs'
import { readJoinedIdentity, resolveSessionId, validateSettings } from './join.mjs'

const ALLOWED_SCHEMES = new Set(['https:', 'http:'])

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: false,
    stdin: false,
    serve: false,
    help: false,
    stateDir: null,
    bridgeSock: null,
    mspTimeoutMs: 15000,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--stdin') opts.stdin = true
    else if (arg === '--serve') opts.serve = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--state-dir' && argv[i + 1]) opts.stateDir = resolve(argv[++i])
    else if (arg === '--bridge-sock' && argv[i + 1]) opts.bridgeSock = resolve(argv[++i])
    else if (arg === '--msp-timeout-ms' && argv[i + 1]) opts.mspTimeoutMs = Number(argv[++i])
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

// Validate that the fleet server URL uses http/https and a valid hostname.
export function validateServerOrigin(serverUrl, env = process.env) {
  let parsed
  try {
    parsed = new URL(serverUrl)
  } catch {
    throw new Error(`Invalid TLDA_FLEET_SERVER URL: ${JSON.stringify(serverUrl)}`)
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new Error(`Unsupported protocol in TLDA_FLEET_SERVER: ${parsed.protocol}`)
  }
  const allowlistRaw = env.TLDA_ALLOWED_SERVER_HOSTS?.trim()
  if (allowlistRaw) {
    const allowed = new Set(allowlistRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
    if (!allowed.has(parsed.hostname.toLowerCase()) && !allowed.has(parsed.host.toLowerCase())) {
      throw new Error(`TLDA_FLEET_SERVER host ${parsed.host} is not in TLDA_ALLOWED_SERVER_HOSTS`)
    }
  }
  return parsed.origin
}

export function resolveConfig(env = process.env, cliOpts = {}) {
  const settings = validateSettings(env)
  const origin = validateServerOrigin(settings.server, env)
  const home = env.HOME || homedir()
  const configDir = cliOpts.stateDir || env.TLDA_CONFIG_DIR || join(home, '.config', 'tlda-muse-cloud')
  mkdirSync(configDir, { recursive: true, mode: 0o700 })

  const agentId = env.FLEET_ID?.trim() || readJoinedIdentity(configDir, settings)
  if (!agentId || !/^fleet:[\w-]+$/.test(agentId)) {
    throw new Error(
      'Cannot determine fleet agent ID. Run scripts/muse-cloud-worker/join.mjs first (or set FLEET_ID).'
    )
  }
  const token = env.TLDA_TOKEN?.trim() || env.TLDA_TOKEN_AGENT?.trim() || env.TLDA_TOKEN_RW?.trim() || undefined
  return {
    ...settings,
    server: origin,
    configDir,
    agentId,
    token,
    stateFile: join(configDir, 'seen-events.jsonl'),
  }
}

// Locate the MSP bridge directory written by agent-runtime/muse-serve-bridge.mjs
// or a container-local MSP bridge for the given session ID.
export function resolveMspStateDir(env = process.env, sessionId = null) {
  if (env.MUSE_MSP_STATE_DIR?.trim()) {
    const explicit = resolve(env.MUSE_MSP_STATE_DIR.trim())
    if (existsSync(join(explicit, 'bridge.sock'))) return explicit
  }
  const home = env.HOME || homedir()
  const runtimeDir = join(home, '.local/state/tlda/muse-msp')
  if (!existsSync(runtimeDir)) return null

  const targetSession = sessionId || (() => {
    try { return resolveSessionId(env).sessionId } catch { /* session id optional here */ return null }
  })()

  let entries
  try {
    entries = readdirSync(runtimeDir, { withFileTypes: true }).filter(d => d.isDirectory())
  } catch {
    // unreadable runtime directory
    return null
  }
  for (const dir of entries) {
    const full = join(runtimeDir, dir.name)
    const metaPath = join(full, 'bridge.json')
    const sockPath = join(full, 'bridge.sock')
    if (!existsSync(sockPath)) continue
    if (!targetSession) return full
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
        if (meta?.sessionId === targetSession || meta?.session_id === targetSession) return full
      } catch {
        // ignore unreadable bridge metadata
      }
    }
  }
  return null
}

// Validate an inbound notice object (either a direct/v1 notice or a broker v2
// notification payload `{ v: 2, recipient, text, priority, unread, event_ids, trace_id }`).
export function validateNotice(raw, expectedAgentId = null) {
  let obj = raw
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return { ok: false, error: 'notice is not valid JSON' }
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'notice must be a JSON object' }
  }
  const agentId = (typeof obj.agent_id === 'string' && obj.agent_id.trim())
    || (typeof obj.recipient === 'string' && obj.recipient.trim())
    || expectedAgentId
  if (!agentId || !/^fleet:[\w-]+$/.test(agentId)) {
    return { ok: false, error: 'notice missing valid agent_id' }
  }
  if (expectedAgentId && agentId !== expectedAgentId) {
    return { ok: false, error: `agent_id mismatch: notice for ${agentId}, expected ${expectedAgentId}` }
  }
  const rawIds = Array.isArray(obj.event_ids)
    ? obj.event_ids
    : (obj.event_id !== undefined ? [obj.event_id] : [])
  let eventIds = rawIds
    .map(id => (typeof id === 'number' && Number.isInteger(id) && id > 0) ? id
      : (typeof id === 'string' && /^\d+$/.test(id.trim())) ? Number(id.trim())
        : null)
    .filter(id => id !== null)
  const text = typeof obj.text === 'string' ? obj.text.trim() : null
  if (!eventIds.length && text) {
    const match = /#(\d+)\b/.exec(text)
    if (match) eventIds = [Number(match[1])]
  }
  if (!eventIds.length && !(obj.v === 2 && text)) {
    return { ok: false, error: 'notice requires at least one positive integer event_id' }
  }
  return {
    ok: true,
    notice: {
      agent_id: agentId,
      event_ids: eventIds,
      text,
      priority: typeof obj.priority === 'string' ? obj.priority : 'normal',
      trace_id: typeof obj.trace_id === 'string' ? obj.trace_id.trim() : null,
    },
  }
}

export function buildTurnText(notice) {
  if (notice.text) return notice.text
  const firstId = notice.event_ids[0]
  return `📬 ${notice.agent_id} · #${firstId}. Check inbox().`
}

// Read seen event IDs from the append-only JSONL state file. Only records that
// were not failed dispatches (`dispatch.ok !== false`) mark their event IDs as
// seen, so a failed MSP turn start that the broker redelivers is retried.
export function loadSeenEventIds(stateFile) {
  const seen = new Set()
  if (!existsSync(stateFile)) return seen
  const lines = readFileSync(stateFile, 'utf8').split('\n').filter(Boolean)
  for (const line of lines) {
    try {
      const row = JSON.parse(line)
      if (row?.dispatch && row.dispatch.ok === false) continue
      if (Array.isArray(row?.event_ids)) {
        for (const id of row.event_ids) seen.add(Number(id))
      }
    } catch {
      // ignore truncated or corrupt state line
    }
  }
  return seen
}

export function recordEvent(stateFile, notice, source = 'stdin', extra = {}) {
  const record = {
    ts: new Date().toISOString(),
    source,
    agent_id: notice.agent_id,
    event_ids: notice.event_ids,
    trace_id: notice.trace_id,
    ...extra,
  }
  appendFileSync(stateFile, JSON.stringify(record) + '\n', { mode: 0o600 })
  return record
}

// Check if all event_ids in the notice have already been processed.
export function isDuplicate(seenSet, eventIds) {
  return eventIds.length > 0 && eventIds.every(id => seenSet.has(Number(id)))
}

// Send a `session/turn/start` JSON-RPC request over the local MSP Unix socket
// (`bridge.sock`) to wake the running Muse session with the notice text.
export async function mspTurnStart({ bridgeSock, sessionId, text, timeoutMs = 15000 }) {
  if (!bridgeSock || !existsSync(bridgeSock)) {
    return {
      ok: false,
      mode: 'no-bridge-sock',
      reason: `MSP bridge socket not found at ${bridgeSock || '(none)'}`,
    }
  }
  return new Promise(resolvePromise => {
    const reqId = `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { sock.destroy() } catch { /* socket cleanup */ }
      resolvePromise(result)
    }
    const sock = createConnection(bridgeSock)
    const timer = setTimeout(() => {
      finish({ ok: false, mode: 'timeout', reason: `MSP turn/start timed out after ${timeoutMs}ms` })
    }, timeoutMs)

    let buffer = ''
    sock.on('connect', () => {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/turn/start',
        params: {
          session_id: sessionId,
          prompt: [{ type: 'text', text }],
        },
      }) + '\n'
      sock.write(payload)
    })

    sock.on('data', chunk => {
      buffer += chunk.toString('utf8')
      let idx
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.id === reqId) {
          if (msg.error) {
            const errMsg = msg.error.message || JSON.stringify(msg.error)
            const busy = /busy|active turn|already running/i.test(errMsg)
            finish({
              ok: false,
              mode: busy ? 'session-busy' : 'rpc-error',
              reason: errMsg,
            })
          } else {
            finish({
              ok: true,
              mode: 'msp-turn-started',
              session_id: sessionId,
              result: msg.result ?? null,
            })
          }
          return
        }
      }
    })

    sock.on('error', err => {
      finish({ ok: false, mode: 'connect-error', reason: err?.message || String(err) })
    })
  })
}

export async function handleNotice(rawNotice, config, {
  dryRun = false,
  source = 'stdin',
  bridgeSock = null,
  mspTimeoutMs = 15000,
  env = process.env,
} = {}) {
  const v = validateNotice(rawNotice, config.agentId)
  if (!v.ok) return { ok: false, error: v.error }

  const seen = loadSeenEventIds(config.stateFile)
  if (isDuplicate(seen, v.notice.event_ids)) {
    return {
      ok: true,
      duplicate: true,
      skipped: true,
      notice: v.notice,
    }
  }

  const turnText = buildTurnText(v.notice)
  let dispatch
  if (dryRun) {
    dispatch = { ok: true, mode: 'dry-run', session_id: config.sessionId, text: turnText }
  } else {
    const resolvedSock = bridgeSock || (() => {
      const dir = resolveMspStateDir(env, config.sessionId)
      return dir ? join(dir, 'bridge.sock') : null
    })()
    dispatch = await mspTurnStart({
      bridgeSock: resolvedSock,
      sessionId: config.sessionId,
      text: turnText,
      timeoutMs: mspTimeoutMs,
    })
  }

  recordEvent(config.stateFile, v.notice, source, { dispatch })

  return {
    ok: true,
    duplicate: false,
    notice: v.notice,
    turnText,
    dispatch,
  }
}

// Subscribe to the tlda broker (/nats) using createBrokerInbox and dispatch
// each arriving urgent or ordinary notice into the local Muse session.
export async function startListener(config, {
  createInbox = createBrokerInbox,
  loadClient,
  bridgeSock = null,
  mspTimeoutMs = 15000,
  dryRun = false,
  env = process.env,
  stderr = process.stderr,
  onNotice = null,
} = {}) {
  const wsServer = config.server.replace(/^http/, 'ws')
  const url = brokerSocketUrl(wsServer, config.token)
  let chain = Promise.resolve()

  const surface = payload => {
    const run = async () => {
      const source = payload?.priority === 'urgent' ? 'broker-urgent' : 'broker-ordinary'
      const result = await handleNotice(payload, config, {
        dryRun,
        source,
        bridgeSock,
        mspTimeoutMs,
        env,
      })
      if (onNotice) await onNotice(result, payload)
      if (!result.ok) {
        stderr.write(`tlda muse-cloud listener: rejected notice (${result.error})\n`)
        return false
      }
      if (result.duplicate) return true
      if (result.dispatch?.ok) return true
      stderr.write(
        `tlda muse-cloud listener: MSP dispatch failed (${result.dispatch?.mode || 'unknown'}: ` +
        `${result.dispatch?.reason || 'no detail'}); requesting broker redelivery\n`
      )
      return false
    }
    const next = chain.then(run, run)
    chain = next.catch(() => {})
    return next
  }

  const inbox = createInbox({
    url,
    agentId: config.agentId,
    surface,
    ...(loadClient ? { loadClient } : {}),
    log: line => stderr.write(`${line}\n`),
  })
  await inbox.start()
  return {
    inbox,
    url,
    stop: () => inbox.stop(),
  }
}

function printHelp() {
  process.stdout.write(
    [
      'Usage: node scripts/muse-cloud-worker/listener.mjs [options]',
      '',
      'Options:',
      '  --serve                 Connect to /nats broker and dispatch notices to local MSP bridge.sock',
      '  --stdin                 Read newline-delimited JSON notices from stdin',
      '  --dry-run               Validate and record notices without opening /nats or bridge.sock',
      '  --state-dir <dir>       Override state directory (default: $TLDA_CONFIG_DIR or ~/.config/tlda-muse-cloud)',
      '  --bridge-sock <path>    Explicit path to local MSP bridge.sock',
      '  --msp-timeout-ms <ms>   Timeout for MSP session/turn/start RPC (default: 15000)',
      '  -h, --help              Show this help text',
      '',
    ].join('\n')
  )
}

async function main() {
  const opts = parseArgs()
  if (opts.help) {
    printHelp()
    return
  }
  const config = resolveConfig(process.env, opts)
  if (opts.stdin) {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
    for await (const line of rl) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const res = await handleNotice(trimmed, config, {
        dryRun: opts.dryRun,
        source: 'stdin',
        bridgeSock: opts.bridgeSock,
        mspTimeoutMs: opts.mspTimeoutMs,
      })
      process.stdout.write(JSON.stringify(res) + '\n')
    }
    return
  }
  if (opts.dryRun && !opts.serve) {
    process.stdout.write(JSON.stringify({
      ok: true,
      mode: 'dry-run-ready',
      agent_id: config.agentId,
      session_id: config.sessionId,
      server: config.server,
      state_file: config.stateFile,
    }) + '\n')
    return
  }
  const running = await startListener(config, {
    bridgeSock: opts.bridgeSock,
    mspTimeoutMs: opts.mspTimeoutMs,
    dryRun: opts.dryRun,
  })
  process.stderr.write(
    `tlda muse-cloud listener: consuming ${running.url} for ${config.agentId} (session ${config.sessionId})\n`
  )
  const shutdown = async () => {
    await running.stop()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error => {
    process.stderr.write(`tlda muse-cloud listener: ${error?.message || String(error)}\n`)
    process.exit(1)
  })
}
