import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createFleetBroker } from './fleet-broker.mjs'
import { NOTIFY_STREAM, notifyDurable } from '../../shared/fleet-notify-subjects.mjs'

// Exercise the real JetStream client with an injected connection.
async function brokerHarness(t) {
  const consumers = new Map()
  const deletions = []
  let deletionError = null
  let creationHold = null
  const reply = value => ({ data: Buffer.from(JSON.stringify(value)) })
  const nc = {
    options: {}, features: { get: () => ({ ok: true }) },
    isClosed: () => false, async close() {}, async *status() {},
    async request(subject, bytes) {
      if (subject === '$JS.API.INFO') return reply({})
      if (subject.startsWith('$JS.API.STREAM.')) return reply({ config: {}, state: {} })
      if (subject.startsWith('$JS.API.CONSUMER.CREATE.')) {
        const { stream_name: stream, config } = JSON.parse(Buffer.from(bytes).toString())
        consumers.set(`${stream}/${config.durable_name}`, { config })
        if (creationHold) await creationHold
        return reply({ config })
      }
      if (subject.startsWith('$JS.API.CONSUMER.INFO.')) {
        const key = subject.slice('$JS.API.CONSUMER.INFO.'.length).replace('.', '/')
        return reply(consumers.get(key) || { error: { code: 404, err_code: 10014, description: 'consumer not found' } })
      }
      if (subject.startsWith('$JS.API.CONSUMER.DELETE.')) {
        const key = subject.slice('$JS.API.CONSUMER.DELETE.'.length).replace('.', '/')
        deletions.push(key)
        if (deletionError) throw deletionError
        return reply(consumers.delete(key) ? { success: true } : { error: { code: 404, err_code: 10014, description: 'consumer not found' } })
      }
      if (subject.startsWith('notify.')) return reply({ stream: 'NOTIFY', seq: 1 })
      throw new Error(`unexpected request: ${subject}`)
    },
  }
  const broker = await createFleetBroker({ url: 'nats://127.0.0.1:4222', maxBytes: 1024, maxAge: '1h', duplicateWindow: '2m', ackWait: '30s' }, { connectImpl: async () => nc, log: {} })
  t.after(() => broker.close())
  return {
    broker, consumers, deletions, failDeletion: error => { deletionError = error },
    holdCreation() { creationHold = new Promise(resolve => { this.releaseCreation = () => { creationHold = null; resolve() } }) },
  }
}

const pair = id => ['ctl', 'msg'].map(cls => `${NOTIFY_STREAM[cls]}/${notifyDurable(id, cls)}`)

test('terminal retirement frees only its pair; reanimation recreates it despite the ensure cache', async t => {
  const { broker, consumers } = await brokerHarness(t)
  for (const agentId of ['fleet:dead', 'fleet:hibernating', 'fleet:awake', 'fleet:unknown']) {
    await broker.publishNotification({ agentId, text: 'mail' })
  }
  consumers.set('UP/server_up_chat', {})
  consumers.set('STATUS/server_status', {})
  await broker.deleteAgentConsumers('fleet:dead')
  for (const key of pair('fleet:dead')) assert.equal(consumers.has(key), false)
  for (const id of ['fleet:hibernating', 'fleet:awake', 'fleet:unknown']) {
    for (const key of pair(id)) assert.equal(consumers.has(key), true)
  }
  assert.equal(consumers.has('UP/server_up_chat'), true)
  assert.equal(consumers.has('STATUS/server_status'), true)
  await broker.publishNotification({ agentId: 'fleet:dead', text: 'mail after reanimation' })
  for (const key of pair('fleet:dead')) assert.equal(consumers.has(key), true, 'a stale ensure cache would leave the reanimated agent without consumers')
})

test('retirement is idempotent when either or both consumers are already absent', async t => {
  const { broker, consumers } = await brokerHarness(t)
  await broker.readerHealth('fleet:dead')
  consumers.delete(pair('fleet:dead')[0])
  await broker.deleteAgentConsumers('fleet:dead')
  await broker.deleteAgentConsumers('fleet:dead')
  assert.equal(consumers.size, 0)
  await broker.readerHealth('fleet:dead')
  assert.equal(consumers.size, 2)
})

test('a deletion failure is reported and does not leave the ensure cache populated', async t => {
  const { broker, consumers, deletions, failDeletion } = await brokerHarness(t)
  await broker.readerHealth('fleet:dead')
  failDeletion(new Error('broker disconnected'))
  await assert.rejects(broker.deleteAgentConsumers('fleet:dead'), /broker disconnected/)
  assert.deepEqual(deletions.sort(), pair('fleet:dead').sort(), 'attempt both classes')
  consumers.clear()
  failDeletion(null)
  await broker.readerHealth('fleet:dead')
  assert.equal(consumers.size, 2)
})

test('retirement waits for an in-flight consumer creation before deleting the pair', async t => {
  const h = await brokerHarness(t)
  h.holdCreation()
  const creating = h.broker.readerHealth('fleet:dead')
  for (let i = 0; i < 100 && h.consumers.size === 0; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.consumers.size, 1, 'the first creation is in flight')
  const retiring = h.broker.deleteAgentConsumers('fleet:dead')
  await new Promise(resolve => setImmediate(resolve))
  h.releaseCreation()
  await Promise.all([creating, retiring])
  assert.equal(h.consumers.size, 0, 'a late creation must not leave a dead consumer or refill the ensure cache')
  await h.broker.readerHealth('fleet:dead')
  assert.equal(h.consumers.size, 2)
})

test('the server death operation awaits consumer cleanup after recording death and retiring the process', async () => {
  const source = readFileSync(new URL('../unified-server.mjs', import.meta.url), 'utf8')
  const start = source.indexOf('async function markAgentDeadAndRetire(')
  const end = source.indexOf('\nasync function failServerMintShell(', start)
  assert.ok(start >= 0 && end > start)
  const calls = []
  const retire = vm.runInNewContext(`(${source.slice(start, end)})`, {
    fleetStore: {
      getActiveTasksByAgent: async () => [], getAgent: async () => ({}),
      markDead: async id => calls.push(['dead', id]), recordRuntimeState: async () => {},
    },
    noteDaemonCapabilitiesChanged() {}, broadcastState() {},
    RUNTIME_KIND: { AI: 'ai' }, RUNTIME_STATUS: { DEAD: 'dead' },
    retireAgentOnOwningDaemon: async id => calls.push(['process-retired', id]),
    fleetBroker: { deleteAgentConsumers: async id => { await Promise.resolve(); calls.push(['consumers-deleted', id]) } },
  })
  await retire('fleet:dead')
  assert.deepEqual(calls, [['dead', 'fleet:dead'], ['process-retired', 'fleet:dead'], ['consumers-deleted', 'fleet:dead']])
})
