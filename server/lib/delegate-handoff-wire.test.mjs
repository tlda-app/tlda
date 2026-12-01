// `delegate({ task_id, mint, handoff: true })` hands the caller's task to a
// successor minted for it. The successor answers to whoever delegated the task
// to the caller, and a successor that never starts gives the task back rather
// than taking it down with it.
// Real server and broker; the daemon is on the broker, answering `mint`.
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'

import { ResilientWS, rejectWsRequests, startWsRequest } from '../../shared/fleet-transport.mjs'
import { FleetStore } from './fleet-store.mjs'
import { openBrokerDaemon } from './test-support/broker-daemon.mjs'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const HAVE_NATS = spawnSync(NATS_SERVER, ['--version']).status === 0
const SKIP = !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)`
const TOKEN = randomBytes(24).toString('hex')
const BROKER_PASSWORD = randomBytes(24).toString('hex')
const ENV_NAME = 'delegate-handoff-wire-test'

const UPSTREAM = 'fleet:handoff-upstream'
const OUTGOING = 'fleet:handoff-outgoing'
const TASK_ID = 'task-handed-off'

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function startServer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-delegate-handoff-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  for (const id of [UPSTREAM, OUTGOING]) await store.upsertAgent({ id, friendly_name: id.slice(6), labels: [], registered_at: now, last_seen: now, dead: false, metadata: { kind: 'claude' } })
  store.setAgentDaemonRoute(OUTGOING, 'mini:testing')
  // The task the outgoing agent holds, delegated to it by the upstream agent.
  await store.upsertTask({
    id: TASK_ID, agent: OUTGOING, description: 'the upstream task', message: 'do the upstream work',
    delegated_by: UPSTREAM, delegated_at: now, status: 'pending', acknowledged: true,
  })
  store.close()
  const port = await unusedPort()
  const natsPort = await unusedPort()
  const wsPort = await unusedPort()
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'server.yaml'), [
    'tokenGating: true', 'tokensFromEnvironmentOnly: true', 'broker:',
    `  url: nats://127.0.0.1:${natsPort}`, '  user: tlda-server', '  passwordEnv: TLDA_BROKER_PASSWORD',
    `  clientWebsocketUrl: ws://127.0.0.1:${wsPort}`, '  maxBytes: 8388608', '  maxAge: 2h', '  duplicateWindow: 2m', '  ackWait: 30s', '',
  ].join('\n'))
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', `  default: ${ENV_NAME}`, '  values:', `    ${ENV_NAME}:`,
    `      database: http://127.0.0.1:${port}`, `      store: http://127.0.0.1:${port}`, '      licenseKey: ""', '',
  ].join('\n'))
  const natsConf = join(dir, 'nats-server.conf')
  writeFileSync(natsConf, readFileSync(join(import.meta.dirname, '..', '..', 'config', 'examples', 'nats-server.conf'), 'utf8')
    .replaceAll('@PORT@', String(natsPort)).replaceAll('@WEBSOCKET_PORT@', String(wsPort))
    .replaceAll('@STORE_DIR@', join(dir, 'jetstream')).replaceAll('@SERVER_PASSWORD@', BROKER_PASSWORD))
  const nats = spawn(NATS_SERVER, ['-c', natsConf], { stdio: 'ignore' })
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'), TLDA_FLEET_DB: dbPath,
      TLDA_CONFIG_DIR: configDir, TLDA_ENV: ENV_NAME, TLDA_TOKEN_RW: TOKEN, TLDA_BROKER_PASSWORD: BROKER_PASSWORD,
      TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      // Plain HTTP, whatever certificate this machine has.
      TLDA_TLS_CERT: join(dir, 'no-cert.pem'), TLDA_TLS_KEY: join(dir, 'no-key.pem'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const sockets = []
  const daemons = []
  t.after(async () => {
    for (const wire of sockets) wire.close()
    for (const daemon of daemons) await daemon.close().catch(() => {})
    if (child.exitCode == null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)) }
    nats.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  })
  const deadline = Date.now() + 90_000
  while (!output.includes('[broker] daemon link started')) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode}: ${output}`)
    if (Date.now() >= deadline) throw new Error(`server did not start: ${output}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  // The frames under test are `spawn` and `report-close` and their replies;
  // the transport library carries them unchanged. A reply comes back whole,
  // error or result, because the assertions read both.
  const pending = new Map()
  let resolveOpen, rejectOpen
  const opened = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject })
  const wire = new ResilientWS({
    url: () => `ws://127.0.0.1:${port}/ws/fleet?token=${TOKEN}`,
    label: 'delegate-handoff-wire-test',
    connectAttemptTimeoutMs: 5000,
    onOpen: () => resolveOpen(),
    onMessage: message => pending.get(message.id)?.resolve(message),
    onClose: reason => {
      rejectOpen(new Error(`fleet wire closed: ${reason}`))
      rejectWsRequests(pending, request => new Error(`fleet wire closed during ${request.type}: ${reason}`))
    },
  })
  sockets.push(wire)
  wire.connect()
  await opened
  const request = (payload) => {
    const id = randomUUID()
    return startWsRequest({
      pending, id, type: payload.type, deadlineMs: 60_000,
      send: () => wire.send({ ...payload, id }),
    })
  }
  const openDaemon = async answerMint => {
    daemons.push(await openBrokerDaemon({ brokerHttpUrl: `http://127.0.0.1:${port}`, token: TOKEN, dir, reply: msg => msg.op === 'mint' ? answerMint(msg) : null }))
  }
  const read = (fn) => {
    const db = new Database(dbPath, { readonly: true })
    try { return fn(db) } finally { db.close() }
  }
  return { request, openDaemon, read }
}

// What `delegate({ task_id, mint: { name }, handoff: true, message })` sends.
function mintHandoff(request) {
  const operationId = `${OUTGOING}:mcp-mint-delegate:${randomUUID()}`
  return request({
    type: 'spawn', from: OUTGOING, operation_id: operationId, fresh: true, name: 'handoff-successor',
    delegate: {
      from: OUTGOING, agent: null, task_id: TASK_ID, handoff: true,
      message: 'finish the upstream work', allow_pending_agent: true, operation_id: operationId,
    },
  })
}

const taskRow = (read) => read(db => {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(TASK_ID)
  return row ? { ...row, metadata: row.metadata ? JSON.parse(row.metadata) : null } : null
})

async function until(check, label) {
  const deadline = Date.now() + 30_000
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 250))
  }
}

test('a handoff to a minted successor keeps the upstream delegator, and the successor reports there', { skip: SKIP, timeout: 180_000 }, async (t) => {
  const { request, openDaemon, read } = await startServer(t)
  await openDaemon(() => ({ ok: true }))

  const reply = await mintHandoff(request)
  assert.equal(reply.error, undefined, JSON.stringify(reply))
  const successor = reply.result.agent_id || reply.result.agentId
  assert.match(successor || '', /^fleet:/, JSON.stringify(reply))
  assert.equal(reply.result.task_id, TASK_ID)

  const task = taskRow(read)
  assert.equal(task.agent, successor, 'the task moved to the successor')
  assert.equal(task.delegated_by, UPSTREAM, 'the task still answers to the upstream delegator, not the outgoing agent')
  assert.match(task.message, /### Handed off to fleet:/)
  assert.match(task.message, new RegExp(`Reports to: ${UPSTREAM}`))

  const delegateEvent = read(db => db.prepare("SELECT metadata FROM events WHERE type = 'delegate' AND task_id = ? ORDER BY id DESC LIMIT 1").get(TASK_ID))
  const meta = JSON.parse(delegateEvent.metadata)
  assert.equal(meta.handoff, true)
  assert.equal(meta.previous_agent, OUTGOING)

  const report = await request({ type: 'report-close', agent: successor, task_id: TASK_ID, summary: 'upstream work finished', operation_id: `report:${randomUUID()}` })
  assert.equal(report.error, undefined, JSON.stringify(report))
  const reportChat = await until(() => read(db => db.prepare(`
    SELECT e.from_id, (SELECT json_group_array(agent_id) FROM recipients r WHERE r.event_id = e.id) AS to_json
    FROM events e WHERE e.type = 'chat' AND e.from_id = ? AND e.text LIKE '%upstream work finished%'
  `).get(successor)), 'the report chat')
  assert.deepEqual(JSON.parse(reportChat.to_json), [UPSTREAM], 'the report goes to the upstream delegator, not the retiring predecessor')
})

test('a successor that fails to launch hands the task back instead of retracting it', { skip: SKIP, timeout: 180_000 }, async (t) => {
  const { request, openDaemon, read } = await startServer(t)
  await openDaemon(() => ({ ok: false, reason: 'launch-failed', error: 'the harness would not start' }))

  const reply = await mintHandoff(request)
  assert.equal(reply.error, undefined, JSON.stringify(reply))

  const task = await until(() => {
    const row = taskRow(read)
    return row?.agent === OUTGOING && row.metadata?.handoff_from === undefined ? row : null
  }, 'the task to come back to the outgoing agent')
  assert.notEqual(task.status, 'retracted')
  assert.equal(task.delegated_by, UPSTREAM)
})
