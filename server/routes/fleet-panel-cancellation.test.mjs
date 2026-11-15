import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { once } from 'node:events'
import { createFleetRouter } from './fleet.mjs'

test('disconnecting fleet-table HTTP request stops after its current store call', async () => {
  let release, entered
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  let probes = 0
  const app = express()
  let closed
  const disconnected = new Promise(resolve => { closed = resolve })
  app.use((req, res, next) => { res.once('close', closed); next() })
  app.use(createFleetRouter({
    requireOperationRead: (req, res, next) => next(),
    fleetStore: {
      getAgent: async () => ({ id: 'human', human: true }),
      getFleetTableSnapshot: async () => ({ roster: ['a', 'b', 'c'].map(id => ({ id, labels: [], metadata: {}, runtime_status: { kind: 'ai', status: 'hibernating' } })) }),
      getChatCounterpartIdsForCandidates: async () => { probes++; entered(); await gate; return [] },
    },
  }))
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const controller = new AbortController()
    const request = fetch(`http://127.0.0.1:${server.address().port}/api/fleet-table?talkedWith=human`, { signal: controller.signal })
    await started
    controller.abort()
    await assert.rejects(request, { name: 'AbortError' })
    await disconnected
    release()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(probes, 1)
  } finally {
    release()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
