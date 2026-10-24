// fleet-broker against a real nats-server: the stream it makes, the subjects
// and payloads it publishes, dedupe of a retried send, and what a publish
// reports when the broker is gone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, AckPolicy } from '@nats-io/jetstream'

import { createFleetBroker, ensureInboxStream, INBOX_STREAM } from './fleet-broker.mjs'
import { inboxSubject, subjectToken } from '../../shared/fleet-inbox-subjects.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'

const NATS_SERVER = process.env.NATS_SERVER || 'nats-server'
const HAVE_NATS = spawnSync(NATS_SERVER, ['--version']).status === 0
const NEED_NATS = { skip: !HAVE_NATS && `no nats-server (tried ${NATS_SERVER}; set NATS_SERVER to its path)` }

const CONFIG = { inboxMaxBytes: 8 * 1024 * 1024, inboxMaxAge: '2h', duplicateWindow: '2m' }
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
  return { url, stop }
}

async function readAll(nc, subjectFilter) {
  const jsm = await jetstreamManager(nc)
  const name = `t${Date.now()}${Math.floor(Math.random() * 1e6)}`
  await jsm.consumers.add(INBOX_STREAM, { name, filter_subject: subjectFilter, ack_policy: AckPolicy.None })
  const c = await jetstream(nc).consumers.get(INBOX_STREAM, name)
  const out = []
  const it = await c.fetch({ max_messages: 100, expires: 1000 })
  for await (const m of it) out.push({ subject: m.subject, msgId: m.headers?.get('Nats-Msg-Id'), body: m.json() })
  return out
}

const event = (id, priority = 'normal') => ({ id, type: 'chat', timestamp: '2026-10-24T00:00:00.000Z', from: 'fleet:sender', text: `message ${id}`, metadata: { priority, trace_id: `trace-${id}` }, recipients: [] })

test('subject tokens keep NATS wildcards and separators out, injectively', () => {
  assert.equal(subjectToken('fleet:12d897fc'), 'fleet:12d897fc')
  assert.equal(subjectToken('a.b'), 'a%2eb')
  assert.equal(subjectToken('a>*'), 'a%3e%2a')
  assert.notEqual(subjectToken('a%2eb'), subjectToken('a.b'))
  assert.equal(inboxSubject('fleet:x', 'urgent'), 'inbox.fleet:x.ctl')
  assert.equal(inboxSubject('fleet:x', 'important'), 'inbox.fleet:x.msg')
  assert.equal(inboxSubject('fleet:x', undefined), 'inbox.fleet:x.msg')
})

test('server.yaml broker key: absent is off, every field required, no credentials in the URL', () => {
  assert.equal(validateServerConfigTopLevel({}).broker, undefined)
  const valid = { url: 'nats://127.0.0.1:4222', ...CONFIG }
  assert.deepEqual(validateServerConfigTopLevel({ broker: valid }).broker, valid)
  for (const key of Object.keys(valid)) {
    const { [key]: _omitted, ...missing } = valid
    assert.throws(() => validateServerConfigTopLevel({ broker: missing }), new RegExp(`broker`), `missing ${key}`)
  }
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...valid, url: 'nats://u:p@127.0.0.1:4222' } }), /without credentials/)
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...valid, url: 'http://127.0.0.1:4222' } }), /nats:\/\//)
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...valid, inboxMaxAge: 14 } }), /duration/)
  assert.throws(() => validateServerConfigTopLevel({ broker: { ...valid, extra: 1 } }), /unknown key/)
})

test('creates the INBOX stream with the configured limits, and re-applies them on restart', NEED_NATS, async t => {
  const { url } = await startNats(t)
  const nc = await connect({ servers: url })
  t.after(() => nc.close())
  const jsm = await jetstreamManager(nc)
  const first = await ensureInboxStream(jsm, CONFIG)
  assert.deepEqual(first.subjects, ['inbox.>'])
  assert.equal(first.storage, 'file')
  assert.equal(first.max_bytes, CONFIG.inboxMaxBytes)
  assert.equal(first.max_age, 2 * 3600e9)
  assert.equal(first.duplicate_window, 120e9)
  const second = await ensureInboxStream(jsm, { ...CONFIG, inboxMaxBytes: 4 * 1024 * 1024 })
  assert.equal(second.max_bytes, 4 * 1024 * 1024)
})

test('publishes one message per recipient, on ctl for urgent and msg otherwise, built from the stored event', NEED_NATS, async t => {
  const { url } = await startNats(t)
  const broker = await createFleetBroker({ url, ...CONFIG }, { log: quiet })
  t.after(() => broker.close())
  const ordinary = await broker.publishEvent(event(41), ['fleet:a', 'fleet:b'])
  const urgent = await broker.publishEvent(event(42, 'urgent'), ['fleet:a'])
  assert.equal(ordinary.published.length, 2)
  assert.equal(urgent.published.length, 1)
  assert.deepEqual([...ordinary.failed, ...urgent.failed], [])

  const nc = await connect({ servers: url })
  t.after(() => nc.close())
  const forA = await readAll(nc, 'inbox.fleet:a.>')
  assert.deepEqual(forA.map(m => [m.subject, m.msgId]), [['inbox.fleet:a.msg', '41:fleet:a'], ['inbox.fleet:a.ctl', '42:fleet:a']])
  assert.deepEqual(forA[0].body, { v: 1, event_id: 41, type: 'chat', timestamp: '2026-10-24T00:00:00.000Z', from: 'fleet:sender', recipient: 'fleet:a', text: 'message 41', priority: 'normal', trace_id: 'trace-41' })
  assert.deepEqual((await readAll(nc, 'inbox.fleet:b.>')).map(m => m.body.event_id), [41])
})

test('a retried send is stored once: same event and recipient is a duplicate, a different event is not', NEED_NATS, async t => {
  const { url } = await startNats(t)
  const broker = await createFleetBroker({ url, ...CONFIG }, { log: quiet })
  t.after(() => broker.close())
  const first = await broker.publishEvent(event(7), ['fleet:a'])
  const retry = await broker.publishEvent(event(7), ['fleet:a'])
  const other = await broker.publishEvent(event(8), ['fleet:a'])
  assert.equal(first.published.length, 1)
  assert.equal(retry.duplicate.length, 1)
  assert.equal(retry.published.length, 0)
  assert.equal(retry.duplicate[0].seq, first.published[0].seq)
  assert.equal(other.published.length, 1)
  const nc = await connect({ servers: url })
  t.after(() => nc.close())
  assert.deepEqual((await readAll(nc, 'inbox.fleet:a.>')).map(m => m.body.event_id), [7, 8])
})

test('with the broker gone, publish reports each recipient as failed and does not throw', NEED_NATS, async t => {
  const { url, stop } = await startNats(t)
  const broker = await createFleetBroker({ url, ...CONFIG }, { log: quiet })
  await stop()
  const outcome = await broker.publishEvent(event(9), ['fleet:a', 'fleet:b'])
  assert.deepEqual(outcome.published, [])
  assert.deepEqual(outcome.failed.map(f => f.recipient).sort(), ['fleet:a', 'fleet:b'])
  for (const f of outcome.failed) assert.ok(f.error, 'each failure carries the client error')
  await broker.close()
})
