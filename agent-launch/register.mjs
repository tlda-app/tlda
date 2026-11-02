import fs from 'fs'
import { randomUUID } from 'node:crypto'
import http from 'http'
import https from 'https'
import os from 'os'
import path from 'path'
import tls from 'tls'
import { getFleetServerUrl, getMachineId, getRwToken } from '../shared/config.mjs'
import { ResilientWS } from '../shared/resilient-ws.mjs'
import { activeEnvName, sanitizeSessionName } from './identity.mjs'
import { createPermissionLedger, readDaemonConfig } from './permission-ledger.mjs'
import { mintSubscriptionsFor, defaultSubscription } from '../shared/subscriptions.mjs'
import { createLocalAgentLedger } from './local-agent-ledger.mjs'
import { createFleetOperationTransport } from '../shared/fleet-operation-transport.mjs'

const MKCERT_CA = path.join(os.homedir(), 'Library/Application Support/mkcert/rootCA.pem')
const TLDA_LOCAL_CERT = path.join(os.homedir(), '.config', 'tlda', 'localhost+2.pem')

function httpForm(url) {
  return String(url || '').replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/+$/, '')
}

function wsForm(url) {
  return httpForm(url).replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')
}

export function resolveApi({ env = process.env, config = null } = {}) {
  if (config !== null) throw new TypeError('resolveApi no longer accepts a legacy config object')
  return httpForm(getFleetServerUrl())
}

// The operator credential the other fleet clients send (mcp-server/fleet-tools.mjs):
// a server that requires fleet authentication refuses the launcher without it.
function credentialHeaders() {
  const token = getRwToken()
  return token ? { Authorization: `Bearer ${token}` } : {}
}

export function tlsOptionsForApi(api) {
  if (!String(api).startsWith('https://') || !fs.existsSync(MKCERT_CA)) return {}
  let localCa = null
  try {
    localCa = fs.readFileSync(MKCERT_CA, 'utf8')
  } catch (e) {
    if (e?.code !== 'EPERM' && e?.code !== 'EACCES' && e?.code !== 'ENOENT') throw e
    try {
      localCa = fs.readFileSync(TLDA_LOCAL_CERT, 'utf8')
    } catch {
      return {}
    }
  }
  const ca = [...tls.rootCertificates, localCa]
  return {
    agent: new https.Agent({ ca }),
    ca,
  }
}

export async function apiJson(pathname, { api = resolveApi(), timeoutMs = 5000, method = 'GET', body = null } = {}) {
  const url = new URL(pathname, api)
  const lib = url.protocol === 'https:' ? https : http
  const payload = body == null ? null : JSON.stringify(body)
  const opts = {
    ...(url.protocol === 'https:' ? { ca: tlsOptionsForApi(api).ca } : {}),
    method,
    headers: { ...credentialHeaders(), ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
  }
  return await new Promise((resolve, reject) => {
    const req = lib.request(url, opts, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${res.statusCode} ${res.statusMessage}`))
          return
        }
        try {
          resolve(body ? JSON.parse(body) : {})
        } catch (e) {
          reject(e)
        }
      })
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function createAgentLaunchHttpTransport(api) {
  return createFleetOperationTransport({
    name: 'agent-launch-http',
    resolveSender: () => getMachineId(),
    resolveDestination: () => 'fleet-server',
    sendEphemeral: async (operation, payload) => {
      if (operation === 'server-state') {
        return apiJson('/api/state', { api, timeoutMs: payload.timeoutMs })
      }
      if (operation === 'check-name') {
        const exclude = payload.excludeId ? `&exclude=${encodeURIComponent(payload.excludeId)}` : ''
        return apiJson(`/api/check-name?name=${encodeURIComponent(payload.name)}${exclude}`, { api })
      }
      throw new Error(`unsupported agent-launch HTTP operation: ${operation}`)
    },
    sendDurable: async () => {
      throw new Error('agent-launch HTTP transport has no durable operations')
    },
  })
}

// A single 2s probe was too fragile against the remote Fly server's real,
// observed latency variance: one missed window silently (for non-localhost
// targets) skipped shell reservation entirely, producing a live, working
// harness process with no server-side identity and no way to ever register
// later (see server-check/registration-skipped spawn-trace events). One retry
// at a longer timeout absorbs a transient blip; both attempts are traced so a
// sustained outage is visible instead of silently deferred.
export async function ensureServer({ api = resolveApi() } = {}) {
  const transport = createAgentLaunchHttpTransport(api)
  const isLocal = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(api)
  const attempts = [2000, 6000]
  let lastError = null
  for (let i = 0; i < attempts.length; i++) {
    try {
      await transport.ephemeral('server-state', { timeoutMs: attempts[i] })
      traceServerCheck({ api, attempt: i + 1, ok: true })
      return true
    } catch (e) {
      lastError = e
      traceServerCheck({ api, attempt: i + 1, ok: false, error: e.message, timeoutMs: attempts[i] })
    }
  }
  if (isLocal) throw new Error(`server unreachable at ${api}: ${lastError?.message}`)
  return false
}

function traceServerCheck(detail) {
  process.stderr.write(`[spawn-trace] server-check ${JSON.stringify({ ts: new Date().toISOString(), ...detail })}\n`)
}

export async function checkFreshNameAvailable(name, { api = resolveApi(), serverUp = true, excludeId = null } = {}) {
  if (!serverUp || !name || name.startsWith('fleet:')) return
  const data = await createAgentLaunchHttpTransport(api).ephemeral('check-name', { name, excludeId })
  const collisions = data.collisions || []
  if (!collisions.length) return
  const kinds = new Map()
  for (const c of collisions) {
    if (!kinds.has(c.kind)) kinds.set(c.kind, [])
    kinds.get(c.kind).push(c.agent_id)
  }
  const lines = [`'${name}' is not available:`]
  if (kinds.has('pseudo_label')) lines.push('reserved routing label (here / away / awake / hibernating / dead / human)')
  if (kinds.has('friendly_name')) lines.push(`already the friendly_name of ${kinds.get('friendly_name')[0]}`)
  if (kinds.has('label')) lines.push(`collides with a label on ${kinds.get('label').length} live agent(s)`)
  throw new Error(lines.join(' '))
}

export async function findAgent(name, { api = resolveApi() } = {}) {
  if (!name) return null
  const local = findLocalAgent(name)
  if (local) return local
  throw new Error(`local wake ledger has no record for "${name}"; this owning-box ledger integrity failure must be repaired before wake`)
}

export function findLocalAgent(name, { ledger = null } = {}) {
  const query = String(name || '').trim()
  if (!query) return null
  const ownedLocalLedger = ledger ? null : createLocalAgentLedger()
  const localSource = ledger?.get?.(query)?.localAgentId ? ledger : ownedLocalLedger
  const local = query.startsWith('local:') || query.startsWith('fleet:')
    ? localSource?.get?.(query)
    : localSource?.findByFriendlyName?.(query)
  if (local) {
    ownedLocalLedger?.close?.()
    return {
      id: local.serverAgentId || local.localAgentId,
      local_agent_id: local.localAgentId,
      server_agent_id: local.serverAgentId,
      friendly_name: local.friendlyName,
      name: local.friendlyName,
      tmux_session: local.process?.tmuxName || null,
      session_id: local.conversation?.sessionId || null,
      session_ids: local.conversation?.sessionId ? [local.conversation.sessionId] : [],
      cwd: local.process?.cwd || undefined,
      dead: false,
      metadata: {
        kind: local.conversation?.harness || undefined,
        model: local.conversation?.model || undefined,
        permissionGrant: local.process?.permissionGrant || undefined,
      },
    }
  }
  ownedLocalLedger?.close?.()
  const ownedLedger = ledger ? null : createPermissionLedger()
  const source = ledger || ownedLedger
  try {
    const rec = query.startsWith('fleet:')
      ? source.get(query)
      : source.findByFriendlyName?.(query)
    if (!rec) return null
    const friendlyName = rec.friendlyName || (!query.startsWith('fleet:') ? query : null)
    return {
      id: rec.id,
      friendly_name: friendlyName,
      name: friendlyName,
      tmux_session: friendlyName ? `fleet-${sanitizeSessionName(friendlyName)}` : null,
      session_id: rec.sessionId,
      session_ids: rec.sessionId ? [rec.sessionId] : [],
      cwd: rec.cwd || undefined,
      dead: false,
      metadata: {
        ...(rec.permissionGrant ? { permissionGrant: rec.permissionGrant } : {}),
        ...(rec.sessionKind ? { kind: rec.sessionKind } : {}),
      },
    }
  } finally {
    ownedLedger?.close?.()
  }
}

export async function markAgentDead(fleetId, { api = resolveApi(), timeoutMs = 5000 } = {}) {
  if (!fleetId) return { ok: false, skipped: true }
  return wsIdentityMessage('mark-dead', { fleetId, api, timeoutMs })
}

function traceIdentityAttempt(detail) {
  process.stderr.write(`[spawn-trace] identity-ws ${JSON.stringify({ ts: new Date().toISOString(), ...detail })}\n`)
}

// One connect-then-ack round trip over the fleet transport library, closed as
// soon as it settles so the library never reconnects it: the caller's own
// attempts are the retries. Failures at either stage are traced with the
// operation id and which stage failed, so a WS hiccup is diagnosable instead
// of surfacing only as an opaque "timed out" spawn failure.
async function wsIdentityAttempt(type, requestId, wsPeer, wsUrl, msg, { api, timeoutMs, attempt }) {
  let stage = 'connect'
  let lastError = null
  let timer = null
  let settle = null
  const result = new Promise((resolve, reject) => { settle = { resolve, reject } })
  let settled = false
  const finish = (error, value) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    rws.close()
    traceIdentityAttempt({ type, requestId, wsPeer, attempt, stage, ok: !error, ...(error ? { error: error.message, timeoutMs } : {}) })
    if (error) settle.reject(error)
    else settle.resolve(value)
  }
  const rws = new ResilientWS({
    url: () => wsUrl,
    headers: credentialHeaders,
    // The bearer credential travels on this socket, so its certificate is
    // always verified (with the local CA when there is one), even for a host
    // the library would otherwise exempt.
    socketOptions: () => ({ ...tlsOptionsForApi(api), rejectUnauthorized: true }),
    label: `identity-ws ${type}`,
    // The library logs a socket error's text and reports only that the
    // attempt ended; keep the text for the trace and the rejection.
    log: line => {
      const match = /\] error: (.*) \(attempt /.exec(line)
      if (match) lastError = match[1]
    },
    onOpen: (ws) => {
      clearTimeout(timer)
      traceIdentityAttempt({ type, requestId, wsPeer, attempt, stage: 'connect', ok: true })
      stage = 'ack'
      timer = setTimeout(() => finish(new Error(`${type} timed out waiting for shell reservation ack from ${wsUrl}`)), timeoutMs)
      ws.send(JSON.stringify(msg))
    },
    onMessage: (data) => {
      if (data?.id !== requestId) return
      // The server answered and refused: a definite answer, unlike a socket
      // that never connected or an ack that never came.
      if (data.error) finish(Object.assign(new Error(data.error.message || data.error), { serverRefused: true }))
      else finish(null, data.result || { ok: true })
    },
    onClose: () => finish(new Error(lastError || `${type} connection to ${wsUrl} closed during ${stage}`)),
  })
  timer = setTimeout(() => finish(new Error(`registration timed out connecting to ${wsUrl}`)), timeoutMs)
  rws.connect()
  return result
}

async function wsIdentityMessage(type, {
  fleetId,
  localAgentId,
  name,
  tmuxSession,
  cwd,
  model,
  effort,
  refresh = false,
  kind = 'claude',
  permissionGrant,
  sessionId,
  metadata,
  subscriptions,
  shell = false,
  failIfNotFresh = false,
  machineId,
  envName,
  api = resolveApi(),
  timeoutMs = 5000,
} = {}) {
  const wsPeer = fleetId || localAgentId || 'unbound-local-agent'
  const wsUrl = `${wsForm(api)}/ws/fleet?agent=${encodeURIComponent(wsPeer)}`
  const msg = {
    type,
    id: null,
    ...(fleetId ? { agent_id: fleetId } : {}),
    ...(localAgentId ? { local_agent_id: localAgentId } : {}),
    name,
    tmux_session: tmuxSession,
    cwd,
    kind,
  }
  if (shell) msg.shell = true
  if (failIfNotFresh) msg.fail_if_not_fresh = true
  if (subscriptions) msg.subscriptions = subscriptions
  const resolvedMachineId = machineId || getMachineId()
  if (resolvedMachineId) msg.machine_id = resolvedMachineId
  const resolvedEnvName = envName || activeEnvName()
  if (resolvedEnvName) {
    msg.env_name = resolvedEnvName
    if (resolvedMachineId) msg.daemon_key = `${resolvedMachineId}:${resolvedEnvName}`
  }
  const meta = { ...(metadata || {}) }
  if (model) meta.model = model
  if (effort) meta.effort = effort
  if (refresh) meta.refresh = true
  if (permissionGrant) {
    meta.permissionGrant = permissionGrant
  }
  if (Object.keys(meta).length) msg.metadata = meta
  const attempts = [timeoutMs, Math.max(timeoutMs * 2, 10000)]
  const transport = createFleetOperationTransport({
    name: 'agent-launch-identity',
    resolveSender: () => localAgentId || fleetId || null,
    resolveDestination: () => fleetId || 'fleet-server',
    sendEphemeral: sendIdentityOperation,
    sendDurable: sendIdentityOperation,
  })

  async function sendIdentityOperation(operation, payload, options) {
    let lastError = null
    for (let i = 0; i < attempts.length; i++) {
      const requestId = options.operationId
      try {
        return await wsIdentityAttempt(operation, requestId, wsPeer, wsUrl, {
          ...payload,
          id: requestId,
          operation_id: requestId,
          fleet_operation: options.envelope,
        }, { api, timeoutMs: attempts[i], attempt: i + 1 })
      } catch (e) {
        lastError = e
      }
    }
    throw lastError
  }

  return transport.durable(type, msg)
}

// The subscriptions declared in daemon.yaml, read here because here is the
// machine that has the file.
function mintSubscriptions() {
  return mintSubscriptionsFor(readDaemonConfig())
}

// The fleet identity a Claude cloud session joins under (server: cloud-identity).
export async function wsCloudIdentity(sessionId, machine, { api = resolveApi(), timeoutMs = 5000 } = {}) {
  const requestId = `cloud-identity:${randomUUID()}`
  const peer = 'unbound-cloud-session'
  const wsUrl = `${wsForm(api)}/ws/fleet?agent=${peer}`
  const result = await wsIdentityAttempt('cloud-identity', requestId, peer, wsUrl, { type: 'cloud-identity', id: requestId, session_id: sessionId, machine }, { api, timeoutMs, attempt: 1 })
  if (!/^fleet:[\w-]+$/.test(result?.agent_id || '')) throw Object.assign(new Error(`cloud-identity returned no fleet id: ${JSON.stringify(result)}`), { serverRefused: true })
  return { fleetId: result.agent_id, joined: result.joined === true }
}

export async function wsReserveShell(options = {}) {
  const subscriptions = mintSubscriptions()
  return wsIdentityMessage('reserve-shell', { ...options, shell: true, subscriptions })
}

export async function wsMintShell(options = {}) {
  const subscriptions = mintSubscriptions()
  return wsIdentityMessage('mint-shell', { ...options, shell: true, subscriptions })
}
