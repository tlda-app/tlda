// Daemon transport is held once per daemon and projected into agent rows on the
// way out. These check the projection and that every HTTP path serving agent
// rows applies it.
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import express from 'express'
import { activityHealthForProjection } from '../../shared/activity-health.mjs'
import { createDaemonTransport } from './daemon-transport.mjs'
import { createFleetRouter } from '../routes/fleet.mjs'

const seen = '2026-10-25T09:00:00.000Z'
// As the store holds it after the last per-agent transport write: a copy of
// the daemon's health in the agent's slot, and a cleared per-agent incident.
const legacyRow = id => ({
  id, friendly_name: id.slice(6), labels: [], dead: false, human: false, last_seen: seen, registered_at: seen,
  route_daemon_key: 'mini:testing',
  metadata: {
    activityHealth: { state: 'ok', boundary: 'transport-connected', reason: 'daemon websocket connected', ts: seen, lastKnownGoodAt: seen },
    activityHealthIncidents: { [`${id}:transport-disconnected`]: { boundary: 'transport-disconnected', state: 'unavailable', raisedAt: '2026-10-25T08:00:00Z', clearedAt: '2026-10-25T08:01:00Z' } },
  },
  runtime_status: { kind: 'ai', status: 'awake', activity: 'unknown', evidence: { activity_health: { state: 'ok', boundary: 'transport-connected', ts: seen } } },
})
const ownRow = id => ({
  ...legacyRow(id),
  metadata: { activityHealth: { state: 'unavailable', boundary: 'watch-stat-failed', reason: 'stat failed', ts: '2026-10-25T09:30:00Z', lastKnownGoodAt: '2026-10-25T09:20:00Z' } },
})
const down = (transport, ts = '2026-10-25T09:44:28.000Z') => transport.record('mini:testing', { state: 'unavailable', boundary: 'transport-disconnected', reason: 'daemon websocket closed', ts })
const up = (transport, ts = '2026-10-25T09:45:10.000Z') => transport.record('mini:testing', { state: 'ok', boundary: 'transport-connected', reason: 'daemon websocket connected', ts })
const shown = agent => activityHealthForProjection(agent.metadata)

test('a daemon with no hello since the server started shows not connected, over its stored health', () => {
  const transport = createDaemonTransport({ startedAt: '2026-10-25T09:40:00.000Z' })
  for (const row of [legacyRow('fleet:a'), ownRow('fleet:b')]) {
    const agent = transport.projectAgent(row)
    assert.equal(shown(agent).state, 'unavailable', 'stored "connected" health from before the restart is not current')
    assert.equal(shown(agent).boundary, 'transport-not-seen')
    assert.equal(agent.runtime_status.evidence.activity_health.boundary, 'transport-not-seen')
  }
  assert.equal(transport.get('mini:testing').boundary, 'transport-not-seen', 'the capabilities snapshot carries it too')
  up(transport)
  assert.equal(shown(transport.projectAgent(ownRow('fleet:b'))).boundary, 'watch-stat-failed', 'the hello shows own health')
})

test('a route that never sends a hello keeps the stored health', () => {
  const transport = createDaemonTransport({ helloless: key => key.startsWith('cloud-box:') })
  const row = { ...legacyRow('fleet:c'), route_daemon_key: 'cloud-box:cloud' }
  assert.deepEqual(transport.projectAgent(row), row)
  assert.equal(transport.get('cloud-box:cloud'), null)
})

test('a disconnected daemon shows unavailable, aged from its last connection, in both copies', () => {
  const transport = createDaemonTransport()
  up(transport, '2026-10-25T09:10:00.000Z')
  down(transport)
  for (const row of [legacyRow('fleet:a'), ownRow('fleet:b')]) {
    const agent = transport.projectAgent(row)
    assert.equal(shown(agent).state, 'unavailable')
    assert.equal(shown(agent).boundary, 'transport-disconnected')
    assert.equal(agent.metadata.activityHealth.lastKnownGoodAt, '2026-10-25T09:10:00.000Z')
    assert.equal(agent.runtime_status.evidence.activity_health.boundary, 'transport-disconnected')
  }
})

test("a connected daemon shows the agent's own health, and a stale transport copy as none", () => {
  const transport = createDaemonTransport()
  down(transport)
  up(transport)
  const own = transport.projectAgent(ownRow('fleet:b'))
  assert.equal(shown(own).boundary, 'watch-stat-failed', 'own health is not overwritten by the hello')
  assert.equal(own.runtime_status.evidence.activity_health.boundary, 'watch-stat-failed')
  const legacy = transport.projectAgent(legacyRow('fleet:a'))
  assert.equal(shown(legacy), null, 'nothing to show: the agent has no health of its own')
  assert.deepEqual(legacy.metadata.activityHealthIncidents, {}, 'per-agent transport incidents are ignored')
})

test('the transport incident is raised once per outage and cleared at the hello', () => {
  const transport = createDaemonTransport()
  assert.equal(up(transport).incident, null)
  const first = down(transport, '2026-10-25T09:44:28.000Z').incident
  assert.deepEqual(first, { boundary: 'transport-disconnected', raisedAt: '2026-10-25T09:44:28.000Z', clearedAt: null })
  assert.deepEqual(down(transport, '2026-10-25T09:44:30.000Z').incident, first, 'an error after a close is the same outage')
  assert.equal(up(transport, '2026-10-25T09:45:10.000Z').incident.clearedAt, '2026-10-25T09:45:10.000Z')
  assert.equal(down(transport, '2026-10-25T10:00:00.000Z').incident.raisedAt, '2026-10-25T10:00:00.000Z', 'a new outage is a new incident')
})

test('humans and agents on another daemon are left alone', () => {
  const transport = createDaemonTransport()
  transport.record('air:testing', { state: 'ok', boundary: 'transport-connected', reason: 'daemon websocket connected', ts: seen })
  down(transport)
  const human = { ...legacyRow('fleet:h'), human: true }
  assert.equal(transport.projectAgent(human), human)
  const other = transport.projectAgent({ ...legacyRow('fleet:o'), route_daemon_key: 'air:testing' })
  assert.equal(shown(other), null, "mini:testing's outage is not shown on air:testing")
})

test('every HTTP path that serves agent rows shows the daemon transport', async () => {
  const transport = createDaemonTransport()
  const rows = [legacyRow('fleet:a'), ownRow('fleet:b')]
  const fleetStore = {
    getAgentsByIds: async ids => rows.filter(row => ids.includes(row.id)),
    findAgent: async name => rows.find(row => row.friendly_name === name) || null,
    getAliveAgentsPage: async () => ({ agents: rows, nextCursor: null }),
    getAliveAgentCounts: async () => ({ total: rows.length }),
    getAliveAgents: async () => rows,
    getFleetTableSnapshot: async () => ({ roster: rows, pendingShells: [], wholeFleet: { total: 2, live: 2, dead: 0, byMachine: {} } }),
    getAgentSummary: async () => ({ total: 2, live: 2, dead: 0, byMachine: {} }),
    resolveAgentQuery: async () => [],
  }
  const app = express()
  app.use(createFleetRouter({
    fleetStore,
    broadcastEvent: () => {}, broadcastState: () => {}, clearEphemeralState: () => {}, suppressEchoFor: () => {},
    sendDaemonEphemeral: async () => { throw new Error('unexpected RPC') },
    resolveRpc: () => { throw new Error('unexpected RPC') },
    daemonConnections: new Map(), resolveSpawnTarget: null, enqueueDaemonMessage: () => {},
    requireOperationRead: () => true,
    projectAgentForClient: transport.projectAgent,
  }))
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  // Each path's agent rows, reduced to the health a reader is shown.
  const paths = {
    lookupByIds: async () => (await (await fetch(`${base}/api/agents/lookup?ids=fleet:a,fleet:b`)).json()).agents.map(shown),
    lookupByName: async () => (await (await fetch(`${base}/api/agents/lookup?name=b`)).json()).agents.map(shown),
    agentsPage: async () => (await (await fetch(`${base}/api/agents`)).json()).agents.map(shown),
    fleetTable: async () => (await (await fetch(`${base}/api/fleet-table`)).json()).agents.map(agent => agent.activity_health),
    rosterTruth: async () => (await (await fetch(`${base}/api/fleet-roster-truth`)).json()).agents.map(agent => agent.activity_health),
  }
  try {
    down(transport)
    for (const [name, read] of Object.entries(paths)) {
      for (const health of await read()) assert.equal(health?.boundary, 'transport-disconnected', `${name} while the daemon is down`)
    }
    up(transport)
    for (const [name, read] of Object.entries(paths)) {
      const boundaries = (await read()).map(health => health?.boundary ?? null)
      assert.ok(boundaries.includes('watch-stat-failed'), `${name} shows the agent's own health while the daemon is up`)
      assert.ok(!boundaries.includes('transport-disconnected'), `${name} no longer shows the outage`)
    }
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
