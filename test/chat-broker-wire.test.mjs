// Stage 1 of docs/messaging-broker-plan.md through the real chat handler: a
// stored send is published to each deliverable recipient's inbox subject
// before the sender is answered, a retried send republishes what the broker
// missed and is deduplicated once it has it, and with no `broker:` key the
// handler is unchanged.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, AckPolicy } from '@nats-io/jetstream'

import { FleetStore } from '../server/lib/fleet-store.mjs'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const HAVE_NATS = spawnSync(NATS_SERVER, ['--version']).status === 0

const SENDER = 'fleet:broker-sender'
const LIVE = 'fleet:broker-live'
const DEAD = 'fleet:broker-dead'
const HUMAN = 'fleet:broker-human'

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitFor(read, needle, what, child, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (!read().includes(needle)) {
    if (child && child.exitCode != null) throw new Error(`server exited ${child.exitCode} before ${what}: ${read()}`)
    if (Date.now() > deadline) throw new Error(`no ${what} within ${timeoutMs}ms: ${read()}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

function sendChat(ws, payload, tempId, timeoutMs = 20_000) {
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off('message', onMessage); reject(new Error(`no chat reply within ${timeoutMs}ms`)) }, timeoutMs)
    const onMessage = raw => {
      let message
      try { message = JSON.parse(raw.toString()) } catch { return }
      if (message.id !== id) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      if (message.error) reject(new Error(`chat refused: ${message.error}`))
      else resolve(message.result)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ type: 'chat', id, _tempId: tempId, from: SENDER, ...payload }))
  })
}

async function inboxMessages(url) {
  const nc = await connect({ servers: url })
  try {
    const jsm = await jetstreamManager(nc)
    const name = `read${Date.now()}`
    await jsm.consumers.add('INBOX', { name, ack_policy: AckPolicy.None })
    const c = await jetstream(nc).consumers.get('INBOX', name)
    const out = []
    for await (const m of await c.fetch({ max_messages: 100, expires: 1000 })) out.push({ subject: m.subject, msgId: m.headers?.get('Nats-Msg-Id'), body: m.json() })
    await jsm.consumers.delete('INBOX', name)
    return out
  } finally { await nc.close() }
}

test('accepted chat reaches the recipient inbox subject before the reply, and a retry republishes what was missed', { skip: !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)` }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-chat-broker-'))
  const configDir = join(root, 'config')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', '  default: broker-test', '  values:', '    broker-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""', '',
  ].join('\n'))
  const natsPort = await unusedPort()
  const natsUrl = `nats://127.0.0.1:${natsPort}`
  const brokerYaml = ['broker:', `  url: ${natsUrl}`, '  inboxMaxBytes: 8388608', '  inboxMaxAge: 2h', '  duplicateWindow: 2m', ''].join('\n')

  const dbPath = join(root, 'fleet.sqlite')
  const seed = new FleetStore(dbPath, { taskDoc: false })
  const stamp = '2026-10-24T00:00:00.000Z'
  for (const [id, extra] of [[SENDER, {}], [LIVE, {}], [DEAD, { dead: true }], [HUMAN, { human: true }]]) {
    await seed.upsertAgent({ id, friendly_name: id.slice(6), labels: [], registered_at: stamp, last_seen: stamp, dead: false, human: false, ...extra })
  }
  seed.close()

  // Same boot shim as the other wire tests: some shells deny os.setPriority.
  const shimPath = join(root, 'setpriority-eacces-shim.cjs')
  writeFileSync(shimPath, `
const os = require('node:os')
const originalSetPriority = os.setPriority
os.setPriority = (...args) => {
  try { return originalSetPriority.apply(os, args) } catch (error) {
    if (error?.info?.code === 'EACCES' || /EACCES/.test(error?.message || '')) return
    throw error
  }
}
`)

  const children = []
  async function startServer(serverYaml) {
    writeFileSync(join(configDir, 'server.yaml'), serverYaml)
    const port = await unusedPort()
    const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
      cwd: join(import.meta.dirname, '..'),
      env: {
        ...process.env, HOST: '127.0.0.1', PORT: String(port),
        PROJECTS_DIR: join(root, 'projects'), TLDA_FLEET_DB: dbPath,
        TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'broker-test', TLDA_DEV_SERVER: '1',
        TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
        NODE_OPTIONS: [`--require=${shimPath}`, process.env.NODE_OPTIONS].filter(Boolean).join(' '),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.push(child)
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    const read = () => output
    await waitFor(read, 'Unified server running', 'server start', child)
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/fleet`)
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
    return { child, ws, read }
  }
  const stopServer = async ({ child, ws }) => {
    ws.close()
    if (child.exitCode == null && child.signalCode == null) await new Promise(resolve => { child.once('exit', resolve); child.kill('SIGKILL') })
  }
  let nats
  t.after(async () => {
    for (const child of children) if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL')
    if (nats && nats.exitCode == null && nats.signalCode == null) nats.kill('SIGKILL')
    rmSync(root, { recursive: true, force: true })
  })

  // 1. Broker configured but not running yet: the send is stored and answered,
  // the old path is untouched, and the reply says the broker did not get it.
  let server = await startServer(brokerYaml)
  const firstTemp = randomUUID()
  const missed = await sendChat(server.ws, { message: 'sent while the broker was down', to: LIVE }, firstTemp)
  assert.ok(missed.ok)
  assert.equal(missed.broker.published, 0)
  assert.match(missed.broker.failed[0].error, /broker not connected/)
  const firstEvent = missed.event_ids[0]

  // 2. The broker comes up; the server connects on its own.
  nats = spawn(NATS_SERVER, ['-a', '127.0.0.1', '-p', String(natsPort), '-js', '-sd', join(root, 'jetstream')], { stdio: 'ignore' })
  await waitFor(server.read, '[broker] connected', 'broker connection', server.child)

  // 3. The sender's retry (same temp id) returns the stored event and
  // publishes what the broker missed; a second retry is a duplicate.
  const retried = await sendChat(server.ws, { message: 'sent while the broker was down', to: LIVE }, firstTemp)
  assert.deepEqual(retried.event_ids, [firstEvent])
  assert.deepEqual(retried.broker, { published: 1, duplicate: 0, failed: [] })
  const again = await sendChat(server.ws, { message: 'sent while the broker was down', to: LIVE }, firstTemp)
  assert.deepEqual(again.broker, { published: 0, duplicate: 1, failed: [] })

  // 4. A fresh send is published before its reply: the PubAck count is in it.
  const urgent = await sendChat(server.ws, { message: 'stop now', to: LIVE, metadata: { priority: 'urgent' } }, randomUUID())
  assert.deepEqual(urgent.broker, { published: 1, duplicate: 0, failed: [] })

  // 5. Dead and human recipients get nothing on the broker.
  const toDead = await sendChat(server.ws, { message: 'to the dead', to: DEAD }, randomUUID())
  const toHuman = await sendChat(server.ws, { message: 'to a person', to: HUMAN }, randomUUID())
  assert.deepEqual(toDead.broker, { published: 0, duplicate: 0, failed: [] })
  assert.deepEqual(toHuman.broker, { published: 0, duplicate: 0, failed: [] })

  // 6. After a server restart the retry goes through fleet.db, not the memory
  // cache, and is still a duplicate inside the window.
  await stopServer(server)
  server = await startServer(brokerYaml)
  await waitFor(server.read, '[broker] connected', 'broker connection after restart', server.child)
  const afterRestart = await sendChat(server.ws, { message: 'sent while the broker was down', to: LIVE }, firstTemp)
  assert.deepEqual(afterRestart.event_ids, [firstEvent])
  assert.deepEqual(afterRestart.broker, { published: 0, duplicate: 1, failed: [] })

  // 7. What the broker holds: one message per event per live recipient,
  // ordinary mail on msg and urgent on ctl, content from the stored row.
  const held = await inboxMessages(natsUrl)
  assert.deepEqual(held.map(m => [m.subject, m.msgId]), [
    [`inbox.${LIVE}.msg`, `${firstEvent}:${LIVE}`],
    [`inbox.${LIVE}.ctl`, `${urgent.event_ids[0]}:${LIVE}`],
  ])
  assert.equal(held[0].body.text, 'sent while the broker was down')
  assert.equal(held[0].body.from, SENDER)
  assert.equal(held[1].body.priority, 'urgent')

  // 8. With no `broker:` key the reply carries no broker field and nothing is
  // published.
  await stopServer(server)
  server = await startServer('# no broker key\n')
  const off = await sendChat(server.ws, { message: 'broker off', to: LIVE }, randomUUID())
  assert.ok(off.ok)
  assert.equal('broker' in off, false)
  assert.equal((await inboxMessages(natsUrl)).length, 2)
  await stopServer(server)
})
