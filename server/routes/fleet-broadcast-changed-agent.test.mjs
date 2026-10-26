// A route that changes an agent's row (name, labels, a singleton seat, its
// metadata) must broadcast that agent: a bare broadcastState() pushes only the
// ephemeral maps, so open tabs never saw the change until a reload.
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import express from 'express'
import { createFleetRouter } from './fleet.mjs'

const writer = { id: 'fleet:w1', friendly_name: 'writer', labels: [], metadata: {} }

async function withRouter(fleetStore, fn, extra = {}) {
  const broadcasts = []
  const app = express()
  app.use(express.json())
  app.use(createFleetRouter({
    fleetStore,
    broadcastEvent: () => {}, broadcastState: arg => broadcasts.push(arg), clearEphemeralState: () => {}, suppressEchoFor: () => {},
    sendDaemonEphemeral: async () => { throw new Error('unexpected RPC') },
    resolveRpc: () => { throw new Error('unexpected RPC') },
    daemonConnections: new Map(), resolveSpawnTarget: null, enqueueDaemonMessage: () => {},
    requireOperationRead: () => true,
    ...extra,
  }))
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const post = async (path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  try { await fn(post, broadcasts) } finally { await new Promise(resolve => server.close(resolve)) }
}

const store = extra => ({
  findAgent: async q => (q === writer.id || q === writer.friendly_name ? { ...writer } : null),
  checkNameAvailable: async () => [],
  ...extra,
})

test('a rename broadcasts the renamed agent', async () => {
  await withRouter(store({ renameAgentFriendlyName: async () => {} }), async (post, broadcasts) => {
    const r = await post('/api/rename', { agent: 'writer', name: 'writer-2' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(broadcasts, ['fleet:w1'])
  })
})

test('a label change broadcasts the relabelled agent', async () => {
  await withRouter(store({ mutateAgentLabels: async () => ({ agent: writer.id, labels: ['docs'] }) }), async (post, broadcasts) => {
    const r = await post('/api/label', { agent: 'writer', operation: 'add', labels: 'docs' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(broadcasts, ['fleet:w1'])
  })
})

test('a seat transfer broadcasts the new holder and every previous holder', async () => {
  const assign = async () => ({ label: 'lead', agent: writer.id, previous_holders: [{ id: 'fleet:old1', name: 'old' }] })
  await withRouter(store({ assignSingletonSeat: assign }), async (post, broadcasts) => {
    const r = await post('/api/singleton-seat', { label: 'lead', agent: 'writer', transfer: true })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(broadcasts, [['fleet:w1', 'fleet:old1']])
  })
})

test('a metadata change broadcasts the agent', async () => {
  await withRouter(store({ upsertAgent: async () => {} }), async (post, broadcasts) => {
    const r = await post('/api/set-metadata', { agent: 'writer', model: 'opus55' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(broadcasts, ['fleet:w1'])
  })
})

test('marking an agent dead broadcasts it', async () => {
  await withRouter(store({ share: async () => {} }), async (post, broadcasts) => {
    const r = await post('/api/agents/fleet:w1/mark-dead', { reason: 'test' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(broadcasts, ['fleet:w1'])
  }, { markAgentDeadAndRetire: async () => {} })
})
