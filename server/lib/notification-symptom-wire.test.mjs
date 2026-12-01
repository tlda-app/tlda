// What the server tells an agent's daemon, and which notifications it sends,
// read off the real wire: a real server, a real nats-server, and a daemon socket
// recording every RPC that arrives on it -- the op name and the symptom, not
// that a function was called. An unrecognised server->daemon type is
// acknowledged normally, so a severed wire would otherwise report health.
//
// The server reports what the broker shows of the agent's reader and chooses no
// remedy: `no-channel` when nobody is pulling its notifications. The daemon
// decides what that means (daemon/notification-symptom-action.mjs).
import './test-support/wire-env.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'
import { createServer } from 'node:net'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import WebSocket from 'ws'
import { connect } from '@nats-io/transport-node'
import { jetstream } from '@nats-io/jetstream'

import { FleetStore } from './fleet-store.mjs'
import { NOTIFY_STREAM, notifyDurable } from '../../shared/fleet-notify-subjects.mjs'
import { openBrokerDaemon } from './test-support/broker-daemon.mjs'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const HAVE_NATS = spawnSync(NATS_SERVER, ['--version']).status === 0
const NEED_NATS = { skip: !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)` }
const ARRIVAL_CEILING_MS = 60_000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { rejectUnauthorized: false }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) { reject(new Error(`HTTP ${res.statusCode}: ${body}`)); return }
        try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
      })
    })
    req.once('error', reject)
  })
}

async function unusedPort() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitForOutput(read, needle, child, what) {
  const deadline = Date.now() + 90_000
  while (!read().includes(needle)) {
    if (child.exitCode != null) throw new Error(`server exited ${child.exitCode} before ${what}: ${read()}`)
    if (Date.now() >= deadline) throw new Error(`no ${what}: ${read()}`)
    await sleep(25)
  }
}

async function openFleetWs(port) {
  const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/fleet`, { rejectUnauthorized: false })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  return ws
}

function request(ws, id, type, payload) {
  return new Promise((resolve, reject) => {
    const onMessage = raw => {
      const message = JSON.parse(String(raw))
      if (message.id !== id) return
      ws.off('message', onMessage)
      if (message.error) reject(new Error(typeof message.error === 'string' ? message.error : JSON.stringify(message.error))); else resolve(message.result)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ id, type, ...payload }))
  })
}

async function waitForSymptom(rpcs) {
  const deadline = Date.now() + ARRIVAL_CEILING_MS
  while (Date.now() < deadline) {
    const hit = rpcs.find(r => r.op === 'notification-symptom')
    if (hit) return hit
    await sleep(25)
  }
  return null
}

// `withReader` stands in for a running MCP: something pulling and acknowledging
// the recipient's ordinary notifications. `notified` collects what it is given.
async function withFleet({ daemonReply, recipientShell = null, withReader = false, subscriptionQuery = 'to:me', notificationPolicy = 'immediate', extraSubscriptions = [] }, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-notification-symptom-'))
  const configDir = join(dir, 'config')
  mkdirSync(configDir, { recursive: true })
  const natsPort = await unusedPort()
  const natsUrl = `nats://127.0.0.1:${natsPort}`
  const wsPort = await unusedPort()
  const brokerPassword = `test-${Date.now()}`
  writeFileSync(join(configDir, 'daemon.yaml'), [
    'environments:', '  default: notification-symptom-test', '  values:', '    notification-symptom-test:',
    '      database: http://127.0.0.1:1', '      store: http://127.0.0.1:1', '      licenseKey: ""', '',
  ].join('\n'))
  writeFileSync(join(configDir, 'server.yaml'), ['broker:', `  url: ${natsUrl}`, '  user: tlda-server', '  passwordEnv: TLDA_BROKER_PASSWORD', '  maxBytes: 8388608', '  maxAge: 2h', '  duplicateWindow: 2m', '  ackWait: 30s', ''].join('\n'))
  writeFileSync(join(dir, 'nats.conf'), readFileSync(join(import.meta.dirname, '..', '..', 'config', 'examples', 'nats-server.conf'), 'utf8')
    .replaceAll('@PORT@', String(natsPort)).replaceAll('@WEBSOCKET_PORT@', String(wsPort))
    .replaceAll('@STORE_DIR@', join(dir, 'jetstream')).replaceAll('@SERVER_PASSWORD@', brokerPassword))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  const now = new Date().toISOString()
  await store.upsertAgent({ id: 'fleet:sender', friendly_name: 'sender', labels: ['sender'], registered_at: now, last_seen: now })
  await store.upsertAgent({
    id: 'fleet:recipient', friendly_name: 'recipient', labels: ['recipient'], registered_at: now,
    // `recipientShell` makes this a reserved shell whose reservation is
    // `agedMs` old.
    last_seen: recipientShell ? new Date(Date.now() - recipientShell.agedMs).toISOString() : now,
    ...(recipientShell ? { metadata: { shell: true } } : {}),
  })
  await store.upsertAgent({ id: 'fleet:target', friendly_name: 'target', labels: ['target'], registered_at: now, last_seen: now })
  await store.ensureSubscription({ owner: 'fleet:recipient', query: subscriptionQuery, notificationPolicy })
  await store.ensureSubscription({ owner: 'fleet:target', query: 'to:me', notificationPolicy: 'immediate' })
  for (const subscription of extraSubscriptions) await store.ensureSubscription({ owner: 'fleet:recipient', ...subscription })
  store.setAgentDaemonRoute('fleet:recipient', 'mini:testing')
  store.setAgentDaemonRoute('fleet:target', 'mini:testing')
  await store.close()

  // This test speaks https:// and wss://, so the server gets its own
  // throwaway pair rather than whichever pair the host's HOME holds (or none).
  const tlsCert = join(dir, 'tls', 'cert.pem'), tlsKey = join(dir, 'tls', 'key.pem')
  mkdirSync(join(dir, 'tls'))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-keyout', tlsKey, '-out', tlsCert], { stdio: 'ignore' })
  const nats = spawn(NATS_SERVER, ['-c', join(dir, 'nats.conf')], { stdio: 'ignore' })
  const port = await unusedPort()
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: join(import.meta.dirname, '..', '..'),
    env: {
      ...process.env,
      HOST: '127.0.0.1', PORT: String(port), PROJECTS_DIR: join(dir, 'projects'),
      TLDA_FLEET_DB: dbPath, TLDA_CONFIG_DIR: configDir, TLDA_ENV: 'notification-symptom-test', TLDA_DEV_SERVER: '1', TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
      TLDA_BROKER_PASSWORD: brokerPassword,
      TLDA_TLS_CERT: tlsCert, TLDA_TLS_KEY: tlsKey,
      // The shell tests age a reservation written before the server starts; a
      // slow start must not carry a fresh one past the deadline.
      TLDA_SPAWN_LOGIN_DEADLINE_MS: '300000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', c => { output += c })
  child.stderr.on('data', c => { output += c })
  const rpcs = []
  const notified = []
  let daemon, senderWs, nc, reader
  try {
    await waitForOutput(() => output, 'Unified server running', child, 'server start')
    await waitForOutput(() => output, '[broker] connected', child, 'broker connection')
    nc = await connect({ servers: natsUrl, user: 'tlda-server', pass: brokerPassword })
    // The daemon end goes straight to the broker's WebSocket listener: this
    // server runs TLS with a test certificate the daemon's client would refuse.
    daemon = await openBrokerDaemon({ brokerHttpUrl: `http://127.0.0.1:${wsPort}`, dir, rpcs, reply: daemonReply })
    senderWs = await openFleetWs(port)
    // What an agent's own consumer holds for it, read once without acknowledging.
    const held = async (agentId, cls = 'msg') => {
      const consumer = await jetstream(nc).consumers.get(NOTIFY_STREAM[cls], notifyDurable(agentId, cls)).catch(() => null)
      if (!consumer) return []
      const out = []
      for await (const m of await consumer.fetch({ max_messages: 20, expires: 1000 })) out.push(m.json())
      return out
    }
    if (withReader) {
      // The server creates the consumer before its first notification, so bind
      // once it exists, the way the MCP does.
      const deadline = Date.now() + 20_000
      for (;;) {
        await request(senderWs, 'reader-prime', 'chat', { from: 'fleet:sender', to: 'recipient', message: 'prime', _tempId: 'reader-prime' })
        const consumer = await jetstream(nc).consumers.get(NOTIFY_STREAM.msg, notifyDurable('fleet:recipient', 'msg')).catch(() => null)
        if (consumer) {
          reader = await consumer.consume({ max_messages: 8 })
          void (async () => { for await (const m of reader) { notified.push({ at: Date.now(), body: m.json() }); m.ack() } })()
          break
        }
        if (Date.now() > deadline) throw new Error('the recipient consumer never appeared')
        await sleep(100)
      }
      while (!notified.some(n => n.body.text.includes('prime'))) await sleep(25)
      rpcs.length = 0
    }
    await fn(senderWs, rpcs, { port, held, notified })
  } finally {
    reader?.stop()
    await nc?.close().catch(() => {})
    await daemon?.close(); senderWs?.close()
    if (child.exitCode == null && child.signalCode == null) {
      child.kill('SIGTERM')
      await new Promise(resolve => child.once('exit', resolve))
    }
    nats.kill('SIGKILL')
    removeTempDir(dir)
  }
}

const sendChat = (ws, id, tempId) => request(ws, id, 'chat', {
  from: 'fleet:sender', to: 'recipient', message: 'a notice for the recipient', _tempId: tempId,
})

test('a persisted between-thread subscription notifies its owner', NEED_NATS, async () => {
  await withFleet({ subscriptionQuery: 'fleet:sender <> recipient' }, async (senderWs, rpcs, { held }) => {
    await sendChat(senderWs, 2, 'between-subscription-proof')
    await sleep(500)
    assert.deepEqual((await held('fleet:recipient')).map(n => n.text.includes('a notice for the recipient')), [true])
  })
})

test('an observer subscription notifies its owner, and wakes it', NEED_NATS, async () => {
  await withFleet({ subscriptionQuery: 'fleet:sender <> fleet:target' }, async (senderWs, rpcs, { held }) => {
    const sent = await request(senderWs, 'observer-chat', 'chat', {
      from: 'fleet:sender', to: 'fleet:target', message: 'observer stream proof', _tempId: 'observer-stream-proof',
    })
    const readBack = await request(senderWs, 'observer-read', 'event-by-id', { event_id: sent.event_ids[0] })
    assert.ok(readBack.event.metadata.wiretap_cc.includes('fleet:recipient'))
    const deadline = Date.now() + 10_000
    while (!rpcs.some(r => r.op === 'notification-symptom' && r.params.agent_id === 'fleet:recipient') && Date.now() < deadline) await sleep(25)
    assert.ok(rpcs.some(r => r.op === 'notification-symptom' && r.params.agent_id === 'fleet:recipient' && r.params.symptom === 'no-channel'), `the sleeping observer is woken. Ops seen: ${JSON.stringify(rpcs.map(r => [r.op, r.params.agent_id]))}`)
    assert.deepEqual((await held('fleet:recipient')).map(n => n.text.includes('observer stream proof')), [true])
  })
})

test('an immediate personal subscription is not overwritten by a matching batch subscription', NEED_NATS, async () => {
  await withFleet({ withReader: true, extraSubscriptions: [{ query: 'to:my_labels', notificationPolicy: 'batch(15s)' }] }, async (senderWs, rpcs, { notified }) => {
    const startedAt = Date.now()
    const result = await sendChat(senderWs, 2, 'overlapping-subscription-proof')
    const deadline = startedAt + 5000
    while (!notified.some(n => n.at >= startedAt) && Date.now() < deadline) await sleep(25)
    const hit = notified.find(n => n.at >= startedAt)
    assert.ok(hit, `notification did not arrive; receipt: ${JSON.stringify(result)}`)
    assert.ok(hit.at - startedAt < 5000, `notification arrived after ${hit.at - startedAt}ms`)
    assert.equal(result.receipts[0].delivery, 'notified')
  })
})

test('a direct batched subscription notifies after its window', NEED_NATS, async () => {
  await withFleet({ withReader: true, notificationPolicy: 'batch(250ms)' }, async (senderWs, rpcs, { notified }) => {
    const sentAt = Date.now()
    await sendChat(senderWs, 22, 'direct-batch-proof')
    await sleep(100)
    assert.equal(notified.filter(n => n.at >= sentAt).length, 0, 'a batched direct message must not notify immediately')
    const deadline = Date.now() + 10_000
    while (!notified.some(n => n.at >= sentAt) && Date.now() < deadline) await sleep(25)
    const hit = notified.find(n => n.at >= sentAt)
    assert.ok(hit, 'the direct batch must eventually notify the recipient')
    assert.ok(hit.at - sentAt >= 200, `batch arrived before its window: ${hit.at - sentAt}ms`)
  })
})

test('an observer batch notifies after its window, and stores no timer state in the event', NEED_NATS, async () => {
  await withFleet({ extraSubscriptions: [{ query: 'fleet:sender <> fleet:target', notificationPolicy: 'batch(250ms)' }] }, async (senderWs, rpcs, { held }) => {
    const sent = await request(senderWs, 23, 'chat', {
      from: 'fleet:sender', to: 'target', message: 'observer batch proof', _tempId: 'observer-batch-proof',
    })
    const readBack = await request(senderWs, 24, 'event-by-id', { event_id: sent.event_ids[0] })
    const deliveries = readBack.event.metadata.subscription_deliveries
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0].recipient, 'fleet:recipient')
    assert.equal(deliveries[0].delivery, 'batched')
    assert.ok(deliveries[0].notifyBy, 'the observer delivery records when its batch becomes due')
    assert.equal(deliveries[0].batch_key, undefined, 'the stored record carries no timer state')
    assert.deepEqual(await held('fleet:recipient'), [], 'not notified before the window')
    const deadline = Date.now() + 10_000
    while (!rpcs.some(r => r.op === 'notification-symptom' && r.params.agent_id === 'fleet:recipient') && Date.now() < deadline) await sleep(25)
    assert.deepEqual((await held('fleet:recipient')).map(n => n.text.includes('observer batch proof')), [true], 'notified once the window closed')
  })
})

test('an agent nobody is reading for is reported as no-channel', NEED_NATS, async () => {
  await withFleet({}, async (senderWs, rpcs) => {
    await sendChat(senderWs, 2, 'symptom-no-channel')
    const hit = await waitForSymptom(rpcs)
    assert.ok(hit, `expected a symptom. Ops seen: ${JSON.stringify(rpcs.map(r => r.op))}`)
    assert.equal(hit.params.symptom, 'no-channel')
    assert.equal(hit.params.agent_id, 'fleet:recipient')
    assert.ok(hit.params.observed_at, 'the symptom carries when it was observed')
    // The whole point of the message: no remedy, no text to deliver.
    assert.equal(hit.params.notify_text, undefined, 'a symptom report must not carry a notification to deliver')
    assert.equal(hit.params.action, undefined, 'a symptom report must not carry a remedy')
  })
})

// The control. An agent whose notifications are being read is not a symptom,
// and reporting it would put every healthy agent in front of its daemon.
test('CONTROL: an agent whose notifications are being read reports no symptom', NEED_NATS, async () => {
  await withFleet({ withReader: true }, async (senderWs, rpcs, { notified }) => {
    await sendChat(senderWs, 2, 'symptom-none')
    while (!notified.some(n => n.body.text.includes('a notice for the recipient'))) await sleep(25)
    await sleep(1500)
    assert.equal(rpcs.filter(r => r.op === 'notification-symptom').length, 0, `a read notification is not a symptom. Ops seen: ${JSON.stringify(rpcs.map(r => r.op))}`)
  })
})

test('THE GATE: a delegate to a hibernating agent reaches its daemon as no-channel', NEED_NATS, async () => {
  await withFleet({}, async (senderWs, rpcs, { held }) => {
    await request(senderWs, 2, 'delegate', {
      agent: 'recipient',
      from: 'fleet:sender',
      message: 'work for a hibernating agent',
      description: 'the gate',
    })
    const hit = await waitForSymptom(rpcs)
    assert.ok(hit, `a delegate must still reach the daemon. Ops seen: ${JSON.stringify(rpcs.map(r => r.op))}`)
    assert.equal(hit.params.symptom, 'no-channel', 'nobody is reading, so the daemon makes a process')
    assert.equal(hit.params.agent_id, 'fleet:recipient')
    assert.equal(hit.params.notify_text, undefined, 'a symptom report must not carry a notification to deliver')
    assert.equal(hit.params.action, undefined, 'a symptom report must not carry a remedy')
    // Delegates are urgent: the notification waits on the control stream.
    assert.ok((await held('fleet:recipient', 'ctl')).some(n => n.text.includes('the gate')), 'the task notification waits for the agent')
  })
})

// What the daemon DID, recorded where the investigation happens: a remedy that
// ran and found the process already there, against one that started it, against
// a report that could not reach the daemon at all.
async function remedyTraceFor(daemonReply) {
  let status = null
  await withFleet({ daemonReply }, async (senderWs, rpcs, { port }) => {
    const sent = await sendChat(senderWs, 2, 'remedy-trace')
    assert.ok(await waitForSymptom(rpcs), `the daemon must receive the symptom. Ops seen: ${JSON.stringify(rpcs.map(r => r.op))}`)
    const deadline = Date.now() + ARRIVAL_CEILING_MS
    while (Date.now() < deadline && !status) {
      const traces = await getJson(`https://127.0.0.1:${port}/api/diagnostics/control-plane-traces?trace_id=${encodeURIComponent(sent.trace_id)}`)
      const hit = (traces.trace?.events || []).find(t => t.operation === 'notification.symptom' && String(t.status || '').startsWith('remedy-'))
      if (hit) { status = hit.status; break }
      await sleep(50)
    }
  })
  return status
}

test('the trace records a remedy that no-opped on an already-live process', NEED_NATS, async () => {
  const status = await remedyTraceFor(message => message.op === 'notification-symptom'
    ? { ok: true, acted: true, action: 'wake', already_alive: true }
    : { ok: true })
  assert.equal(status, 'remedy-no-op')
})

// Without this control, a status that is always `remedy-no-op` -- because the
// reply is never read at all -- passes the test above.
test('CONTROL: the trace records a remedy that started a process', NEED_NATS, async () => {
  const status = await remedyTraceFor(message => message.op === 'notification-symptom'
    ? { ok: true, acted: true, action: 'wake', already_alive: false }
    : { ok: true })
  assert.equal(status, 'remedy-applied')
})

test('a queued report is not recorded as a remedy that did nothing', NEED_NATS, async () => {
  const status = await remedyTraceFor(message => message.op === 'notification-symptom'
    ? { ok: true, queued: true }
    : { ok: true })
  assert.equal(status, 'remedy-queued')
})

// A pending shell past its login deadline is an unreachable agent; one inside it
// has a process being made right now, and reporting it would race every spawn.
test('a shell PAST its login deadline reaches its daemon as no-channel', NEED_NATS, async () => {
  await withFleet({ recipientShell: { agedMs: 10 * 60_000 } }, async (senderWs, rpcs) => {
    await sendChat(senderWs, 2, 'stale-shell')
    const hit = await waitForSymptom(rpcs)
    assert.ok(hit, `a failed mint must be reported like any other unread agent. Ops seen: ${JSON.stringify(rpcs.map(r => r.op))}`)
    assert.equal(hit.params.symptom, 'no-channel')
    assert.equal(hit.params.agent_id, 'fleet:recipient')
  })
})

test('CONTROL: a shell INSIDE its login deadline still reports nothing', NEED_NATS, async () => {
  await withFleet({ recipientShell: { agedMs: 2_000 } }, async (senderWs, rpcs) => {
    await sendChat(senderWs, 2, 'fresh-shell')
    await sleep(3_000)
    assert.equal(rpcs.find(r => r.op === 'notification-symptom'), undefined, `a mint still starting must not be reported. Ops seen: ${JSON.stringify(rpcs.map(r => r.op))}`)
  })
})

// An amend notifies the recipient of the original like a new message does, and
// a sleeping recipient is woken by it.
test('an amend notifies the recipient', NEED_NATS, async () => {
  await withFleet({ withReader: true }, async (senderWs, rpcs, { notified }) => {
    const sent = await sendChat(senderWs, 2, 'amend-original')
    await request(senderWs, 3, 'amend', { from: 'fleet:sender', event_id: sent.event_ids[0], message: 'the amended text' })
    const deadline = Date.now() + 10_000
    while (!notified.some(n => n.body.text.includes('the amended text')) && Date.now() < deadline) await sleep(25)
    assert.ok(notified.some(n => n.body.text.includes('the amended text')), `the amend reached the reader: ${JSON.stringify(notified.map(n => n.body.text))}`)
  })
})

test('an amend to a sleeping recipient wakes it', NEED_NATS, async () => {
  await withFleet({}, async (senderWs, rpcs) => {
    const sent = await sendChat(senderWs, 2, 'amend-sleeper-original')
    await waitForSymptom(rpcs)
    rpcs.length = 0
    await request(senderWs, 3, 'amend', { from: 'fleet:sender', event_id: sent.event_ids[0], message: 'amended while asleep' })
    const hit = await waitForSymptom(rpcs)
    assert.ok(hit, `the amend must reach the daemon. Ops seen: ${JSON.stringify(rpcs.map(r => r.op))}`)
    assert.equal(hit.params.symptom, 'no-channel')
    assert.equal(hit.params.agent_id, 'fleet:recipient')
  })
})
