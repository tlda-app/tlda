import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import YAML from 'yaml'
import { connect } from '@nats-io/transport-node'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'
import { brokerDrainCheck } from './broker-drain-check.mjs'
import { createFleetBroker } from '../server/lib/fleet-broker.mjs'
import { daemonStreamConfigs } from '../server/lib/daemon-broker-link.mjs'
import { upSubject } from '../shared/fleet-daemon-subjects.mjs'
import { NEED_NATS, startTestBroker } from '../server/lib/test-support/broker.mjs'
import { unusedPort } from '../server/lib/unified-server-test-harness.mjs'

test('rollback waits for what the broker still holds: unhandled records and untaken urgent notices', NEED_NATS, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-drain-'))
  const broker = await startTestBroker(dir)
  t.after(() => { broker.stop(); rmSync(dir, { recursive: true, force: true }) })
  const config = YAML.parse(readFileSync(join(broker.configDir, 'server.yaml'), 'utf8')).broker
  const environment = { TLDA_BROKER_PASSWORD: broker.password }
  const nc = await connect({ servers: broker.natsUrl, user: 'tlda-server', pass: broker.password })
  t.after(() => nc.close())
  const jsm = await jetstreamManager(nc)
  for (const stream of daemonStreamConfigs(config)) await jsm.streams.add(stream)
  const fleet = await createFleetBroker(config, { environment, log: { log() {} } })
  t.after(() => fleet.close())

  assert.equal((await brokerDrainCheck({ config, environment })).ok, true, 'nothing held')

  await jetstream(nc).publish(upSubject('mini:testing', 'other'), JSON.stringify({ type: 'activity-event' }))
  const held = await brokerDrainCheck({ config, environment })
  assert.deepEqual([held.ok, held.up], [false, 1])
  await jsm.streams.purge('UP')

  await fleet.publishNotification({ agentId: 'fleet:asleep', text: 'delegate: do the thing', priority: 'urgent', unread: 1 })
  await fleet.publishNotification({ agentId: 'fleet:asleep', text: 'ordinary', priority: 'normal', unread: 1 })
  const urgent = await brokerDrainCheck({ config, environment })
  assert.equal(urgent.ok, false)
  assert.equal(urgent.urgentTotal, 1)
  assert.equal(urgent.ordinaryTotal, 1, 'ordinary notices are reported')
  await jsm.streams.purge('NOTIFY_CTL')
  const drained = await brokerDrainCheck({ config, environment })
  assert.equal(drained.ok, true, 'an ordinary notice alone does not hold a rollback')
})

test('a broker that cannot be reached is a refusal', async () => {
  const report = await brokerDrainCheck({
    config: { url: `nats://127.0.0.1:${await unusedPort()}`, maxBytes: 1, maxAge: '1h', duplicateWindow: '2m', ackWait: '30s' },
  })
  assert.equal(report.ok, false)
  assert.match(report.reason, /broker unreachable/)
})
