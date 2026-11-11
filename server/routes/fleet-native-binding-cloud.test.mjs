import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import express from 'express'
import { createFleetRouter } from './fleet.mjs'

// A cloud agent has no daemon, so the native-child lookup has a definite
// answer for it: no binding. A local agent's daemon is still asked.
async function withRoute(routes, fn) {
  const asked = []
  const app = express()
  app.use(express.json())
  app.use(createFleetRouter({
    fleetStore: {
      getAgent: async id => ({ id, friendly_name: id, dead: false, session_id: 'own-session', metadata: {} }),
      getAgentDaemonRoute: async id => routes[id] || null,
    },
    broadcastEvent: () => {}, broadcastState: () => {}, clearEphemeralState: () => {}, suppressEchoFor: () => {},
    sendDaemonEphemeral: async (daemonKey, op) => {
      asked.push([daemonKey, op])
      const error = new Error(`No fleet-daemon connected for ${daemonKey}`)
      error.code = 'NO_DAEMON'
      throw error
    },
    resolveRpc: () => ({ via: 'none' }),
    daemonConnections: new Map(),
    resolveSpawnTarget: null,
    requireOperationRead: (req, res, next) => next(),
    daemonless: key => !!key && key.split(':')[0] === 'claude-cloud-x',
  }))
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await fn(`http://127.0.0.1:${server.address().port}`, asked)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

test('a cloud agent has no native children: the lookup answers 404 at once, without asking a daemon', async () => {
  await withRoute({ 'fleet:cloud': { daemon_key: 'claude-cloud-x:cloud' } }, async (base, asked) => {
    const res = await fetch(`${base}/api/fleet/native-subagent-binding/fleet%3Acloud/toolu_1?selector=tool-use`)
    assert.equal(res.status, 404)
    assert.match((await res.json()).error, /runs no daemon, so its agents have no registered native children/)
    assert.deepEqual(asked, [])
  })
})

test('a local agent whose daemon is unreachable still gets no answer (503), so a child cannot pass as its parent', async () => {
  await withRoute({ 'fleet:local': { daemon_key: 'mini:testing' } }, async (base, asked) => {
    const res = await fetch(`${base}/api/fleet/native-subagent-binding/fleet%3Alocal/toolu_1?selector=tool-use`)
    assert.equal(res.status, 503)
    assert.deepEqual(asked, [['mini:testing', 'native-subagent-routes']])
  })
})
