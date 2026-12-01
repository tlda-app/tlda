// Notification durables on a real nats-server running the shipped
// config/examples/nats-server.conf: how many the broker admits, and what a
// recreated durable delivers.
import './test-support/wire-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, AckPolicy, DeliverPolicy } from '@nats-io/jetstream'
import { createFleetBroker } from './fleet-broker.mjs'
import { NOTIFY_STREAM, notifyDurable, notifySubject } from '../../shared/fleet-notify-subjects.mjs'
import { NEED_NATS, startTestBroker } from './test-support/broker.mjs'

const BROKER = { maxBytes: 8388608, maxAge: '2h', duplicateWindow: '2m', ackWait: '30s', user: 'tlda-server', passwordEnv: 'TLDA_BROKER_PASSWORD' }

async function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-broker-consumers-'))
  const nats = await startTestBroker(dir)
  t.after(() => { nats.stop(); rmSync(dir, { recursive: true, force: true }) })
  const config = { ...BROKER, url: nats.natsUrl }
  const environment = { TLDA_BROKER_PASSWORD: nats.password }
  // Each call is a fresh server process as far as the ensure cache goes.
  const server = async () => {
    const broker = await createFleetBroker(config, { log: {}, environment })
    t.after(() => broker.close())
    return broker
  }
  const nc = await connect({ servers: nats.natsUrl, user: 'tlda-server', pass: nats.password })
  t.after(() => nc.close())
  return { server, jsm: await jetstreamManager(nc), js: jetstream(nc) }
}

async function drain(js, agentId, cls) {
  const consumer = await js.consumers.get(NOTIFY_STREAM[cls], notifyDurable(agentId, cls))
  const texts = []
  for (;;) {
    const m = await consumer.next({ expires: 1000 })
    if (!m) return texts
    texts.push(JSON.parse(m.string()).text)
    m.ack()
  }
}

test('the shipped broker admits more than 1000 notification durables per stream', NEED_NATS, async t => {
  const { server, jsm } = await harness(t)
  const broker = await server()
  const agents = Array.from({ length: 1001 }, (_, i) => `fleet:${String(i).padStart(8, '0')}`)
  for (let i = 0; i < agents.length; i += 50) await Promise.all(agents.slice(i, i + 50).map(agentId => broker.readerHealth(agentId)))
  for (const stream of Object.values(NOTIFY_STREAM)) assert.equal((await jsm.streams.info(stream)).state.consumer_count, 1001)
})

test('a recreated durable delivers only notices published after it', NEED_NATS, async t => {
  const { server, jsm, js } = await harness(t)
  const agentId = 'fleet:recreated'
  const first = await server()
  await first.publishNotification({ agentId, text: 'old urgent', priority: 'urgent' })
  await first.publishNotification({ agentId, text: 'old mail' })
  assert.deepEqual(await drain(js, agentId, 'ctl'), ['old urgent'])
  assert.deepEqual(await drain(js, agentId, 'msg'), ['old mail'])
  // Retired outside this server process, so its ensure cache never learns of it.
  for (const cls of ['ctl', 'msg']) await jsm.consumers.delete(NOTIFY_STREAM[cls], notifyDurable(agentId, cls))
  const second = await server()
  await second.publishNotification({ agentId, text: 'new urgent', priority: 'urgent' })
  await second.publishNotification({ agentId, text: 'new mail' })
  assert.deepEqual(await drain(js, agentId, 'ctl'), ['new urgent'])
  assert.deepEqual(await drain(js, agentId, 'msg'), ['new mail'])
})

test('a durable made with DeliverPolicy.All is still ensured, and keeps its policy and its pending notice', NEED_NATS, async t => {
  const { server, jsm, js } = await harness(t)
  const agentId = 'fleet:predates-new'
  const broker = await server()
  await broker.publishNotification({ agentId: 'fleet:other', text: 'creates the streams' })
  for (const cls of ['ctl', 'msg']) {
    await jsm.consumers.add(NOTIFY_STREAM[cls], {
      durable_name: notifyDurable(agentId, cls), filter_subject: notifySubject(agentId, cls),
      ack_policy: AckPolicy.Explicit, deliver_policy: DeliverPolicy.All, ack_wait: 30e9, max_deliver: -1,
    })
  }
  await js.publish(notifySubject(agentId, 'ctl'), JSON.stringify({ text: 'waiting urgent' }))
  await broker.publishNotification({ agentId, text: 'new urgent', priority: 'urgent' })
  for (const cls of ['ctl', 'msg']) {
    assert.equal((await jsm.consumers.info(NOTIFY_STREAM[cls], notifyDurable(agentId, cls))).config.deliver_policy, DeliverPolicy.All)
  }
  assert.deepEqual(await drain(js, agentId, 'ctl'), ['waiting urgent', 'new urgent'])
})
