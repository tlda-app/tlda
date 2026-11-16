// fleet-broker against a real nats-server: the streams it makes, what a
// notification looks like and where it goes, keep-newest for ordinary mail and
// keep-all for control, dedupe of a repeat, the reader symptoms a daemon is
// told, and what a publish reports when the broker is gone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'

import { createFleetBroker, notificationText, readerSymptom } from './fleet-broker.mjs'
import { NOTIFY_STREAM, notifyDurable, notifySubject, subjectToken } from '../../shared/fleet-notify-subjects.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const HAVE_NATS = spawnSync(NATS_SERVER, ['--version']).status === 0
const NEED_NATS = { skip: !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)` }

const CONFIG = { maxBytes: 8 * 1024 * 1024, maxAge: '2h', duplicateWindow: '2m', ackWait: '30s' }
const quiet = { log() {} }

async function freePort() {
  const srv = createServer()
  await new Promise(done => srv.listen(0, '127.0.0.1', done))
  const { port } = srv.address()
  await new Promise(done => srv.close(done))
  return port
}

async function startNats(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-broker-'))
  const port = await freePort()
  const proc = spawn(NATS_SERVER, ['-a', '127.0.0.1', '-p', String(port), '-js', '-sd', dir], { stdio: 'ignore' })
  const url = `nats://127.0.0.1:${port}`
  for (let i = 0; ; i++) {
    try { const nc = await connect({ servers: url }); await nc.close(); break }
    catch (error) { if (i > 50) throw error; await new Promise(done => setTimeout(done, 100)) }
  }
  const stop = () => new Promise(done => { if (proc.exitCode !== null || proc.signalCode !== null) return done(); proc.once('exit', done); proc.kill('SIGKILL') })
  t.after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }) })
  return { url, stop, pause: () => proc.kill('SIGSTOP'), resume: () => proc.kill('SIGCONT') }
}

// What the agent's own durable consumer is given. Read once and not
// acknowledged, so call it once per consumer in a test.
async function pending(url, agentId, cls) {
  const nc = await connect({ servers: url })
  try {
    const consumer = await jetstream(nc).consumers.get(NOTIFY_STREAM[cls], notifyDurable(agentId, cls))
    const out = []
    for await (const m of await consumer.fetch({ max_messages: 50, expires: 1000 })) out.push({ subject: m.subject, body: m.json() })
    return out
  } finally { await nc.close() }
}

test('subject tokens keep NATS wildcards and separators out, injectively', () => {
  assert.equal(subjectToken('fleet:12d897fc'), 'fleet:12d897fc')
  assert.equal(subjectToken('a.b'), 'a%2eb')
  assert.equal(subjectToken('a>*'), 'a%3e%2a')
  assert.notEqual(subjectToken('a%2eb'), subjectToken('a.b'))
  assert.equal(notifySubject('fleet:x', 'ctl'), 'notify.fleet:x.ctl')
  assert.equal(notifySubject('fleet:x', 'msg'), 'notify.fleet:x.msg')
})

test('the notice says how much is waiting only when there is more than one', () => {
  assert.equal(notificationText('📬 hi', 1), '📬 hi')
  assert.equal(notificationText('📬 hi', null), '📬 hi')
  assert.equal(notificationText('📬 hi', 4), '📬 hi (4 unread)')
})

test('reader symptoms: nobody pulling, pulling but not acknowledging, or fine', () => {
  assert.equal(readerSymptom(null), 'no-channel')
  assert.equal(readerSymptom({ num_waiting: 0, num_ack_pending: 0, num_redelivered: 0 }), 'no-channel')
  assert.equal(readerSymptom({ num_waiting: 1, num_ack_pending: 1, num_redelivered: 2 }), 'channel-silent')
  assert.equal(readerSymptom({ num_waiting: 1, num_ack_pending: 1, num_redelivered: 0 }), null)
  assert.equal(readerSymptom({ num_waiting: 1, num_ack_pending: 0, num_redelivered: 0 }), null)
  const active = { num_waiting: 0, num_ack_pending: 1, num_redelivered: 2, config: { ack_wait: 1e9 }, delivered: { last_active: '2026-11-11T00:00:00.000Z' }, ts: '2026-11-11T00:00:00.500Z' }
  assert.equal(readerSymptom(active), null, 'submission progress is a live channel without a waiting pull')
  assert.equal(readerSymptom({ ...active, ts: '2026-11-11T00:00:01.000Z' }), 'no-channel', 'a stopped handler loses its lease')
  assert.equal(readerSymptom({ ...active, num_waiting: 1, ts: '2026-11-11T00:00:01.000Z' }), 'channel-silent')
})

test('server.yaml broker key: absent is off, the limits required, no credentials in the URL', () => {
  assert.equal(validateServerConfigTopLevel({}).broker, undefined)
  const valid = { url: 'nats://127.0.0.1:4222', ...CONFIG }
  assert.deepEqual(validateServerConfigTopLevel({ broker: valid }).broker, valid)
  for (const key of Object.keys(valid)) {
    const { [key]: _omitted, ...missing } = valid
    assert.throws(() => validateServerConfigTopLevel({ broker: missing }), /broker/, `missing ${key}`)
  }
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...valid, url: 'nats://u:p@127.0.0.1:4222' } }), /with no credentials/)
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...valid, maxAge: 14 } }), /duration/)
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...valid, user: 'tlda-server' } }), /go together/)
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...valid, clientWebsocketUrl: 'ws://10.0.0.5:8443' } }), /loopback/)
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...valid, extra: 1 } }), /unknown key/)
})

test('ordinary mail keeps only the newest notification, with the unread count; control keeps every one', NEED_NATS, async t => {
  const { url } = await startNats(t)
  const broker = await createFleetBroker({ url, ...CONFIG }, { log: quiet })
  t.after(() => broker.close())
  for (let i = 1; i <= 3; i++) {
    await broker.publishNotification({ agentId: 'fleet:a', text: `📬 message ${i}`, priority: 'normal', unread: i, eventIds: [i], msgId: `${i}:fleet:a` })
  }
  await broker.publishNotification({ agentId: 'fleet:a', text: '📬 stop', priority: 'urgent', unread: 4, eventIds: [4], msgId: '4:fleet:a' })
  await broker.publishNotification({ agentId: 'fleet:a', text: '📬 stop again', priority: 'urgent', unread: 5, eventIds: [5], msgId: '5:fleet:a' })

  const msg = await pending(url, 'fleet:a', 'msg')
  assert.deepEqual(msg.map(m => m.body.text), ['📬 message 3 (3 unread)'])
  assert.equal(msg[0].subject, 'notify.fleet:a.msg')
  assert.deepEqual(msg[0].body, { v: 2, recipient: 'fleet:a', text: '📬 message 3 (3 unread)', priority: 'normal', unread: 3, event_ids: [3], trace_id: null })
  assert.deepEqual((await pending(url, 'fleet:a', 'ctl')).map(m => m.body.text), ['📬 stop (4 unread)', '📬 stop again (5 unread)'])
  assert.deepEqual(await pending(url, 'fleet:b', 'msg').catch(() => []), [], 'nothing for an agent nobody notified')
})

test('a repeat of the same notification is stored once', NEED_NATS, async t => {
  const { url } = await startNats(t)
  const broker = await createFleetBroker({ url, ...CONFIG }, { log: quiet })
  t.after(() => broker.close())
  const first = await broker.publishNotification({ agentId: 'fleet:a', text: '📬 x', priority: 'urgent', msgId: '7:fleet:a' })
  const repeat = await broker.publishNotification({ agentId: 'fleet:a', text: '📬 x', priority: 'urgent', msgId: '7:fleet:a' })
  assert.equal(first.duplicate, false)
  assert.equal(repeat.duplicate, true)
  assert.equal(repeat.seq, first.seq)
  assert.equal((await pending(url, 'fleet:a', 'ctl')).length, 1)
})

test('with nobody reading, the reader symptom is no-channel; with a reader pulling, none', NEED_NATS, async t => {
  const { url } = await startNats(t)
  const broker = await createFleetBroker({ url, ...CONFIG }, { log: quiet })
  t.after(() => broker.close())
  assert.equal((await broker.rosterReaderHealth('fleet:a')).symptom, 'no-channel')
  const nc = await connect({ servers: url })
  t.after(() => nc.close())
  const jsm = await jetstreamManager(nc)
  await assert.rejects(jsm.consumers.info(NOTIFY_STREAM.msg, notifyDurable('fleet:a', 'msg')), error => error.status === 404)
  assert.equal((await broker.readerHealth('fleet:a')).symptom, 'no-channel', 'wake ensures both durable consumers before observing')
  for (const cls of ['msg', 'ctl']) assert.ok(await jsm.consumers.info(NOTIFY_STREAM[cls], notifyDurable('fleet:a', cls)))
  const consumer = await jetstream(nc).consumers.get(NOTIFY_STREAM.msg, notifyDurable('fleet:a', 'msg'))
  const messages = await consumer.consume({ max_messages: 4 })
  t.after(() => messages.stop())
  // A pull consumer asks the server for messages only while it is iterated.
  void (async () => { for await (const m of messages) m.ack() })()
  for (let i = 0; i < 50 && (await broker.readerHealth('fleet:a')).symptom; i++) await new Promise(done => setTimeout(done, 50))
  assert.equal((await broker.readerHealth('fleet:a')).symptom, null)
  assert.ok((await jsm.consumers.info(NOTIFY_STREAM.msg, notifyDurable('fleet:a', 'msg'))).num_waiting > 0)
})

test('with the broker gone, a publish rejects rather than hanging', NEED_NATS, async t => {
  const { url, stop } = await startNats(t)
  const broker = await createFleetBroker({ url, ...CONFIG }, { log: quiet })
  await broker.publishNotification({ agentId: 'fleet:a', text: '📬 before', priority: 'normal', msgId: '1:fleet:a' })
  await stop()
  await assert.rejects(broker.publishNotification({ agentId: 'fleet:a', text: '📬 after', priority: 'normal', msgId: '2:fleet:a' }))
  await broker.close()
})

test('a roster read times out promptly when a connected broker stops answering', NEED_NATS, async t => {
  const { url, pause, resume } = await startNats(t)
  const broker = await createFleetBroker({ url, ...CONFIG }, { log: quiet })
  t.after(() => broker.close())
  assert.equal((await broker.rosterReaderHealth('fleet:a')).symptom, 'no-channel')
  pause()
  try {
    const started = performance.now()
    await assert.rejects(broker.rosterReaderHealth('fleet:a'), /timeout/i)
    assert.ok(performance.now() - started < 1000, 'the roster must not use the default 5s JetStream timeout')
  } finally { resume() }
  assert.equal((await broker.rosterReaderHealth('fleet:a')).symptom, 'no-channel')
})

test('the server takes its broker password out of the environment it would hand to children', async () => {
  const { brokerCredentials } = await import('./fleet-broker.mjs')
  const { takeBrokerPassword } = await import('./broker-password.mjs')
  const environment = { TLDA_BROKER_PASSWORD: 'sentinel-pw', PATH: '/bin' }
  const config = { user: 'tlda-server', passwordEnv: 'TLDA_BROKER_PASSWORD' }
  const kept = takeBrokerPassword(config, environment)
  assert.deepEqual(environment, { PATH: '/bin' }, 'gone from the environment children inherit')
  assert.deepEqual(brokerCredentials(config, kept), { user: 'tlda-server', pass: 'sentinel-pw' }, 'and still there for the broker connection')
  assert.deepEqual(takeBrokerPassword({}, { X: '1' }), {}, 'no broker password configured: nothing taken')
  const unconfigured = { TLDA_BROKER_PASSWORD: 'sentinel-pw', X: '1' }
  takeBrokerPassword(undefined, unconfigured)
  assert.deepEqual(unconfigured, { X: '1' }, 'the standard variable is taken with no broker section')
  const custom = { TLDA_BROKER_PASSWORD: 'sentinel-a', OTHER_PW: 'sentinel-b', X: '1' }
  assert.deepEqual(takeBrokerPassword({ passwordEnv: 'OTHER_PW' }, custom), { TLDA_BROKER_PASSWORD: 'sentinel-a', OTHER_PW: 'sentinel-b' })
  assert.deepEqual(custom, { X: '1' }, 'both the configured and the standard variable are taken')
})
