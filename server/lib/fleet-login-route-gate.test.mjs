import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'

import { FleetStore } from './fleet-store.mjs'
import { ResilientWS } from '../../shared/resilient-ws.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { upgradeStatus as httpUpgradeStatus } from './test-support/upgrade-status.mjs'

const serverOrigins = new Map()

async function stopChild(child) {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise(resolve => child.once('exit', resolve))
}

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitForServer(child) {
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const deadline = Date.now() + 90_000
  while (!output.includes('Unified server running')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  serverOrigins.set(child.testPort, `${output.match(/Unified server running on (https?):\/\//)[1]}://127.0.0.1:${child.testPort}`)
}

function request(ws, id, type, payload) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { ws.off('message', onMessage); reject(new Error(`fleet ${type} request timed out`)) }, 5000)
    const onMessage = raw => {
      const message = JSON.parse(String(raw))
      if (message.id !== id) return
      clearTimeout(timeout)
      ws.off('message', onMessage)
      if (message.error) reject(new Error(message.error.message || message.error))
      else resolve(message.result)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ id, type, ...payload }))
  })
}

async function openFleetWs(port, options = {}) {
  const { query = '', route = '/ws/fleet', ...socketOptions } = options
  const ws = new WebSocket(`${serverOrigins.get(port).replace(/^http/, 'ws')}${route}${query}`, { rejectUnauthorized: false, ...socketOptions })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  return ws
}

// The status an upgrade gets: 101 when it opens, else the refusal's code.
const upgradeStatus = (port, route, { headers } = {}) => httpUpgradeStatus(serverOrigins.get(port), route, headers)

function startServer(dir, dbPath, port, extraEnv = {}) {
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: dbPath,
      TLDA_DEV_SERVER: '1',
      TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      // Plain HTTP whatever certificate the host holds (as dd473cdcf): these paths never exist.
      TLDA_TLS_CERT: join(dir, 'no-tls', 'cert.pem'), TLDA_TLS_KEY: join(dir, 'no-tls', 'key.pem'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.testPort = port
  return child
}

test('agent login requires daemon route proof before clearing a shell', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-login-route-gate-'))
  const dbPath = join(dir, 'fleet.db')
  const now = new Date().toISOString()
  let store = new FleetStore(dbPath, { taskDoc: false })
  await store.upsertAgent({
    id: 'fleet:recipient',
    friendly_name: 'recipient',
    labels: [],
    registered_at: now,
    last_seen: now,
    metadata: { shell: true },
  })
  store.close()

  const port = await unusedPort()
  const child = startServer(dir, dbPath, port)
  let ws
  try {
    await waitForServer(child)
    ws = await openFleetWs(port)

    const filtered = new WebSocket(`${serverOrigins.get(port).replace(/^http/, 'ws')}/ws/fleet?agent=${encodeURIComponent('fleet:recipient')}`, { rejectUnauthorized: false })
    await new Promise((resolve, reject) => {
      filtered.once('open', resolve)
      filtered.once('error', reject)
    })
    // A socket's agent comes from its login, never from ?agent= on its URL.
    // Probed with an operation that acts as the connection's own agent.
    await assert.rejects(
      request(filtered, 'query-filter-is-not-auth', 'lecture-recording-proposal', { project: 'none', recording_id: 'none' }),
      /requires an authenticated fleet-agent connection/
    )
    filtered.close()

    await assert.rejects(
      request(ws, 1, 'login', { agent_id: 'fleet:recipient' }),
      /requires daemon route information/
    )
  } finally {
    ws?.close()
    await stopChild(child)
  }

  try {
    store = new FleetStore(dbPath, { taskDoc: false })
    const shell = await store.getAgent('fleet:recipient')
    assert.equal(shell.metadata.shell, true)
    assert.equal(store.getAgentDaemonRoute('fleet:recipient'), null)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gated fleet sockets require operator credentials; rebind and logout stop pushes', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-socket-auth-'))
  const config = join(dir, 'config')
  mkdirSync(config)
  writeFileSync(join(config, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, requireFleetAuthentication: true }))
  const port = await unusedPort()
  writeFileSync(join(config, 'daemon.yaml'), JSON.stringify({ machineId: 'fleet-wire-test', environments: { default: 'testing', values: { testing: { database: `http://127.0.0.1:${port}`, store: `http://127.0.0.1:${port}`, licenseKey: '' } } } }))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  const now = new Date().toISOString()
  await store.upsertAgent({ id: 'fleet:wire-operator', friendly_name: 'wireoperator', human: true, registered_at: now, metadata: { mintSubscriptionsWrittenAt: now } })
  await store.upsertAgent({ id: 'fleet:wire-mcp', friendly_name: 'wiremcp', registered_at: now, metadata: { shell: true, mintSubscriptionsWrittenAt: now } })
  store.close()
  const extraEnv = {
    TLDA_CONFIG_DIR: config, TLDA_TOKEN_AGENT: 'fleet-wire-operator', TLDA_CLASSROOM_DB: join(dir, 'classroom.db'),
  }
  let child = startServer(dir, join(dir, 'fleet.db'), port, extraEnv)
  const sockets = []
  let resilient
  const requestJson = async (route, body, headers = {}) => {
    const response = await fetch(`${serverOrigins.get(port)}${route}`, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { response, data: await response.json() }
  }
  const waitForEvent = (ws, type) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { ws.off('message', listen); reject(new Error(`missing ${type} positive control`)) }, 5000)
    const listen = raw => {
      const frame = JSON.parse(String(raw))
      if ((frame.event || frame.type) !== type) return
      clearTimeout(timeout); ws.off('message', listen); resolve(frame)
    }
    ws.on('message', listen)
  })
  try {
    await waitForServer(child)
    for (const options of [{}, { query: '?agent=fleet%3Awire-mcp' }, { headers: { Authorization: 'Bearer wrong' } }, { headers: { cookie: 'tlda_token=%E0%A4%A' } }]) {
      await assert.rejects(async () => {
        const unexpected = await openFleetWs(port, options)
        sockets.push(unexpected)
        return unexpected
      }, /401/, 'anonymous/invalid/claimed-id upgrade never opens or receives RPC data')
    }
    // Daemons and MCPs reach the broker through /nats. Its credential check
    // runs before the broker route, so with no broker configured an admitted
    // caller gets 404 (no route) and a refused one 401.
    assert.equal(await upgradeStatus(port, '/nats'), 401, 'an anonymous daemon or MCP cannot reach the broker')
    assert.equal(await upgradeStatus(port, '/nats?token=fleet-wire-operator'), 404, 'the operator token on the query is admitted')
    assert.equal(await upgradeStatus(port, '/nats', { headers: { Authorization: 'Bearer fleet-wire-operator' } }), 404, 'the operator token in a header is admitted')
    const operator = await openFleetWs(port, { headers: { cookie: 'tlda_token=fleet-wire-operator' } })
    sockets.push(operator)
    assert.equal((await request(operator, 'login-operator', 'login', { name: 'wireoperator' })).id, 'fleet:wire-operator')

    // Drive the actual Node transport with its header option, not a claimed id.
    resilient = new ResilientWS({ url: () => `${serverOrigins.get(port).replace(/^http/, 'ws')}/ws/fleet`, headers: () => ({ Authorization: 'Bearer fleet-wire-operator' }), label: 'fleet-auth-control', onMessage: () => {}, log: () => {} })
    await new Promise((resolve, reject) => { resilient._onOpen = resolve; resilient.connect(); setTimeout(() => reject(new Error('header transport did not open')), 5000).unref() })
    const node = resilient.ws
    const nodeLogin = { agent_id: 'fleet:wire-mcp', machine_id: 'wire-machine', env_name: 'testing', kind: 'codex' }
    assert.equal((await request(node, 'node-login', 'login', nodeLogin)).agent.id, 'fleet:wire-mcp')
    const delivered = waitForEvent(node, 'agents-delta')
    await request(operator, 'register-peer', 'register', { agent_id: 'fleet:wire-peer', name: 'wirepeer', human: true })
    await delivered

    // Registration is through the real classroom API; its cookie continues to
    // identify a student, but grants no operator fleet access.
    const course = await requestJson('/api/classroom/courses', { id: 'wire-class', title: 'Wire class', preferredName: 'Teacher', instructorDisplayName: 'Teacher', instructorUniversityLogin: 'wireteacher' }, { Authorization: 'Bearer fleet-wire-operator' })
    assert.equal(course.response.status, 201)
    const registered = await requestJson('/api/classroom/courses/wire-class/register', { preferredName: 'Student', universityLogin: 'wirestudent' })
    assert.equal(registered.response.status, 201)
    const studentCookie = `tlda_classroom_token=${registered.data.enrollmentToken}`
    assert.equal((await requestJson('/api/classroom/me', null, { cookie: studentCookie })).response.status, 200)
    await assert.rejects(openFleetWs(port, { headers: { cookie: studentCookie } }), /401/)
    assert.equal(await upgradeStatus(port, '/nats', { headers: { cookie: studentCookie } }), 401, 'a student cannot reach the broker')
    assert.equal(await upgradeStatus(port, '/nats', { headers: { cookie: `tlda_classroom_token=${course.data.token}` } }), 401, 'a course token without fleet access cannot reach the broker')
    await assert.rejects(openFleetWs(port, { headers: { cookie: `tlda_classroom_token=${course.data.token}` } }), /401/)

    let pushed = 0
    const countPush = raw => { if (JSON.parse(String(raw)).event) pushed++ }
    node.on('message', countPush)
    await assert.rejects(request(node, 'failed-rebind', 'login', { name: 'missingperson' }), /No agent named/)
    const before = pushed
    const stillLive = waitForEvent(operator, 'agents-delta')
    await request(operator, 'register-third', 'register', { agent_id: 'fleet:wire-third', name: 'wirethird', human: true })
    await stillLive
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(pushed, before, 'a failed rebind clears eligibility while the positive control receives the broadcast')
    await request(node, 'reauthenticate', 'login', nodeLogin)
    const resumed = waitForEvent(node, 'agents-delta')
    await request(operator, 'register-fourth', 'register', { agent_id: 'fleet:wire-fourth', name: 'wirefourth', human: true })
    await resumed
    const closed = new Promise(resolve => node.once('close', resolve))
    node.send(JSON.stringify({ id: 'logout', type: 'logout' }))
    await closed
    assert.equal(node.readyState, WebSocket.CLOSED)
    operator.terminate()
    resilient.close()
    for (const ws of sockets) ws.terminate()
    await stopChild(child)
    writeFileSync(join(config, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true, requireFleetAuthentication: false }))
    child = startServer(dir, join(dir, 'fleet.db'), port, extraEnv)
    await waitForServer(child)
    const legacy = await openFleetWs(port)
    sockets.push(legacy)
    assert.equal((await request(legacy, 'legacy-login', 'login', nodeLogin)).agent.id, 'fleet:wire-mcp', 'old MCP without headers works while enforcement is off')
    const legacyPush = waitForEvent(legacy, 'agents-delta')
    await request(legacy, 'legacy-update', 'register', { agent_id: 'fleet:legacy-peer', name: 'legacypeer', human: true })
    await legacyPush
    // With enforcement off, /nats keeps the token gate alone.
    assert.equal(await upgradeStatus(port, '/nats?token=fleet-wire-operator'), 404, 'enforcement off: a token is admitted')
    assert.equal(await upgradeStatus(port, '/nats'), 401, 'enforcement off: the token gate still refuses no token')
  } finally {
    resilient?.close()
    for (const ws of sockets) ws.terminate()
    await stopChild(child)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fleet enforcement is explicit and cannot silently run without token gating', () => {
  assert.doesNotThrow(() => validateServerConfigTopLevel({}))
  assert.doesNotThrow(() => validateServerConfigTopLevel({ requireFleetAuthentication: false }))
  assert.throws(() => validateServerConfigTopLevel({ requireFleetAuthentication: 'true' }), /boolean/)
  assert.throws(() => validateServerConfigTopLevel({ requireFleetAuthentication: true }), /tokenGating/)
  assert.doesNotThrow(() => validateServerConfigTopLevel({ requireFleetAuthentication: true, tokenGating: true }))
})

test('agent login writes the daemon route projection from the login proof', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-login-route-proof-'))
  const dbPath = join(dir, 'fleet.db')
  const now = new Date().toISOString()
  let store = new FleetStore(dbPath, { taskDoc: false })
  await store.upsertAgent({
    id: 'fleet:recipient',
    friendly_name: 'recipient',
    labels: [],
    is_manager: true,
    registered_at: now,
    last_seen: now,
    metadata: { shell: true },
  })
  store.close()

  const port = await unusedPort()
  const child = startServer(dir, dbPath, port)
  let ws
  try {
    await waitForServer(child)
    ws = await openFleetWs(port)

    const result = await request(ws, 1, 'login', {
      agent_id: 'fleet:recipient',
      machine_id: 'mini',
      env_name: 'testing',
      metadata: { kind: 'codex' },
    })

    assert.equal(result.ok, true)
    assert.equal(result.agent.id, 'fleet:recipient')
    // The login request still carries machine_id/env_name on the wire; the
    // projected reply carries the joined key, which is what routing uses.
    assert.equal(result.agent.route_daemon_key, 'mini:testing')
    assert.equal(result.agent.metadata.shell, undefined)
    assert.equal(result.agent.is_manager, true)
  } finally {
    ws?.close()
    await stopChild(child)
  }

  try {
    store = new FleetStore(dbPath, { taskDoc: false })
    assert.deepEqual(store.getAgentDaemonRoute('fleet:recipient'), {
      agent_id: 'fleet:recipient',
      daemon_key: 'mini:testing',
    })
    const agent = await store.getAgent('fleet:recipient')
    assert.equal(agent.metadata.shell, undefined)
    assert.equal(agent.is_manager, true)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an ACK-loss login replay claims the replacement socket without a second lifecycle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-login-ack-loss-'))
  const dbPath = join(dir, 'fleet.db')
  const now = new Date().toISOString()
  let store = new FleetStore(dbPath, { taskDoc: false })
  await store.upsertAgent({
    id: 'fleet:recipient', friendly_name: 'recipient', labels: [],
    registered_at: now, last_seen: now, metadata: { shell: true },
  })
  store.close()

  const port = await unusedPort()
  const child = startServer(dir, dbPath, port)
  let first
  let replacement
  let missingRoute
  let wrongRoute
  try {
    await waitForServer(child)
    const login = {
      type: 'login', operation_id: 'channel-login-ack-loss',
      agent_id: 'fleet:recipient', machine_id: 'mini', env_name: 'testing',
      metadata: { kind: 'codex' },
    }
    first = await openFleetWs(port)
    assert.equal((await request(first, 'first-login', login.type, login)).ok, true)
    first.close()

    missingRoute = await openFleetWs(port)
    await assert.rejects(
      request(missingRoute, 'missing-route-replay', login.type, {
        type: 'login', operation_id: login.operation_id, agent_id: login.agent_id,
      }),
      /does not match the completed claim/
    )
    await assert.rejects(
      request(missingRoute, 'missing-route-ack', 'lecture-recording-proposal', { project: 'none', recording_id: 'none' }),
      /requires an authenticated fleet-agent connection/
    )

    wrongRoute = await openFleetWs(port)
    await assert.rejects(
      request(wrongRoute, 'wrong-route-replay', login.type, { ...login, env_name: 'stable' }),
      /does not match the completed claim/
    )
    await assert.rejects(
      request(wrongRoute, 'wrong-route-ack', 'lecture-recording-proposal', { project: 'none', recording_id: 'none' }),
      /requires an authenticated fleet-agent connection/
    )

    replacement = await openFleetWs(port)
    assert.equal((await request(replacement, 'replayed-login', login.type, login)).ok, true)
    // Claimed: the same probe now gets past the connection check.
    await assert.rejects(
      request(replacement, 'replacement-claim-proof', 'lecture-recording-proposal', { project: 'none', recording_id: 'none' }),
      /requires an existing project/
    )
  } finally {
    first?.close()
    missingRoute?.close()
    wrongRoute?.close()
    replacement?.close()
    await stopChild(child)
  }

  try {
    store = new FleetStore(dbPath, { taskDoc: false })
    const logins = store.db.prepare("SELECT COUNT(*) c FROM events WHERE type = 'login'").get().c
    assert.equal(logins, 1)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
