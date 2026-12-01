// `delegate({ mint: { machine } })` launches the fresh agent on the connected
// daemon it names; anything not connected is refused with the connected list;
// omitted, the minter's usual route is unchanged.
// Real server and broker; two daemons, mini and air, are on the broker.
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
const ENV_NAME = 'mint-machine-wire-test'

const MINTER = 'fleet:mint-machine-minter'

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function startServer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-mint-machine-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  await store.upsertAgent({ id: MINTER, friendly_name: MINTER.slice(6), labels: [], registered_at: now, last_seen: now, dead: false, metadata: { kind: 'claude' } })
  // The minter lives on mini, so its usual route is mini.
  store.setAgentDaemonRoute(MINTER, 'mini:testing')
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
    label: 'mint-machine-wire-test',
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
  const openDaemon = async machineId => {
    const daemon = await openBrokerDaemon({ brokerHttpUrl: `http://127.0.0.1:${port}`, token: TOKEN, dir, machineId, envName: 'testing', reply: () => ({ ok: true }) })
    daemons.push(daemon)
    return daemon
  }
  const read = (fn) => {
    const db = new Database(dbPath, { readonly: true })
    try { return fn(db) } finally { db.close() }
  }
  return { request, openDaemon, read }
}

// What `delegate({ mint: { name, machine }, message })` sends.
function mint(request, extra = {}) {
  const operationId = `${MINTER}:mcp-mint-delegate:${randomUUID()}`
  return request({
    type: 'spawn', from: MINTER, operation_id: operationId, fresh: true, name: `minted-${randomUUID().slice(0, 6)}`,
    cwd: '/tmp', ...extra,
    delegate: { from: MINTER, agent: null, message: 'work', description: 'work', allow_pending_agent: true, operation_id: operationId },
  })
}

const mintsOn = daemon => daemon.rpcs.filter(rpc => rpc.op === 'mint')

async function until(check, label) {
  const deadline = Date.now() + 30_000
  for (;;) {
    if (check()) return
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

test('a named machine mints there; an unconnected one is refused with the list; omitted keeps the minter\'s route', { skip: SKIP, timeout: 180_000 }, async (t) => {
  const { request, openDaemon } = await startServer(t)
  const mini = await openDaemon('mini')
  const air = await openDaemon('air')

  const chosen = await mint(request, { machine: 'air:testing' })
  assert.equal(chosen.error, undefined, JSON.stringify(chosen))
  await until(() => mintsOn(air).length === 1, 'the mint on air')
  assert.equal(mintsOn(mini).length, 0, "nothing launched on the minter's own machine")
  assert.equal(mintsOn(air)[0].params.modelOptions?.machine, undefined, 'machine is never a daemon model option')

  const refused = await mint(request, { machine: 'studio:testing' })
  assert.match(JSON.stringify(refused), /machine \\"studio:testing\\" is not a connected daemon — connected: (air:testing, mini:testing|mini:testing, air:testing)/)

  const usual = await mint(request)
  assert.equal(usual.error, undefined, JSON.stringify(usual))
  await until(() => mintsOn(mini).length === 1, 'the mint on mini')
  assert.equal(mintsOn(air).length, 1, 'an omitted machine does not go to air')
})
