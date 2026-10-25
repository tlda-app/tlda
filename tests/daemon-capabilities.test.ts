import assert from 'node:assert/strict'
import test from 'node:test'
import { applyDaemonCapabilities, clearDaemonCapabilities, effectiveAgentMetadata, effectiveTerminalInputAllowed } from '../src/fleet/daemon-capabilities.mjs'
import { formatFleetAgentActivityHealthForAgent } from '../src/shapes/FleetAgentDirectoryModel'

// An agent row as the server last sent it, before its daemon went down: the row
// is no longer resent for a daemon flip, so it keeps these values.
const agent = (extra = {}) => ({
  id: 'fleet:a', route_daemon_key: 'mini:testing', terminalInputAllowed: true,
  metadata: { activityHealth: { state: 'ok', boundary: 'transport-connected', ts: '2026-10-25T09:00:00Z', lastKnownGoodAt: '2026-10-25T09:00:00Z' } },
  ...extra,
})

test('without a map entry the row fields are used', () => {
  clearDaemonCapabilities()
  assert.equal(effectiveTerminalInputAllowed(agent()), true)
  assert.equal(effectiveTerminalInputAllowed(agent({ terminalInputAllowed: false })), false)
  assert.deepEqual(effectiveAgentMetadata(agent()), agent().metadata)
})

test("the daemon's entry decides terminal input and transport health", () => {
  clearDaemonCapabilities()
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': { terminalInputAllowed: false, transport: { state: 'unavailable', boundary: 'transport-disconnected', ts: '2026-10-25T09:44:28Z' } } } })
  assert.equal(effectiveTerminalInputAllowed(agent()), false, 'the stale row true is overridden')
  const meta = effectiveAgentMetadata(agent())
  assert.equal(meta.activityHealth.state, 'unavailable')
  assert.equal(meta.activityHealth.lastKnownGoodAt, '2026-10-25T09:00:00Z', 'the last good time is kept for the age shown')
  assert.match(formatFleetAgentActivityHealthForAgent(agent()), /activity unavailable/)
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': { terminalInputAllowed: true, transport: { state: 'ok', boundary: 'transport-connected', ts: '2026-10-25T09:44:40Z' } } } })
  assert.equal(effectiveTerminalInputAllowed(agent()), true)
  assert.equal(formatFleetAgentActivityHealthForAgent(agent()), '')
})

test("an agent's own health is not replaced by its daemon's transport", () => {
  clearDaemonCapabilities()
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': { terminalInputAllowed: true, transport: { state: 'ok', boundary: 'transport-connected', ts: '09:45' } } } })
  const own = agent({ metadata: { activityHealth: { state: 'unavailable', boundary: 'watch-stat-failed', ts: '09:40', lastKnownGoodAt: '09:00' } } })
  assert.equal(effectiveAgentMetadata(own).activityHealth.boundary, 'watch-stat-failed')
  assert.match(formatFleetAgentActivityHealthForAgent(own), /activity unavailable/)
})

test('an agent on another daemon is unaffected', () => {
  clearDaemonCapabilities()
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': { terminalInputAllowed: false, transport: null } } })
  assert.equal(effectiveTerminalInputAllowed(agent({ route_daemon_key: 'air:testing' })), true)
})

test('an up-transition missed while disconnected is corrected by the login snapshot', () => {
  clearDaemonCapabilities()
  const down = { terminalInputAllowed: false, transport: { state: 'unavailable', boundary: 'transport-disconnected', ts: '09:44' } }
  const up = { terminalInputAllowed: true, transport: { state: 'ok', boundary: 'transport-connected', ts: '09:45' } }
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': down, 'gone:testing': down } })
  assert.equal(effectiveTerminalInputAllowed(agent()), false)
  // The socket drops; the "up" delta is broadcast while this client is away.
  assert.equal(clearDaemonCapabilities(), true)
  assert.equal(effectiveTerminalInputAllowed(agent({ terminalInputAllowed: false })), false, 'while away the row decides')
  // On re-login the server sends the whole current map.
  applyDaemonCapabilities({ snapshot: true, entries: { 'mini:testing': up } })
  assert.equal(effectiveTerminalInputAllowed(agent({ terminalInputAllowed: false })), true, 'the snapshot overrides a stale row')
  assert.equal(formatFleetAgentActivityHealthForAgent(agent()), '')
})

test('a snapshot replaces the map rather than merging into it', () => {
  clearDaemonCapabilities()
  applyDaemonCapabilities({ snapshot: false, entries: { 'gone:testing': { terminalInputAllowed: false, transport: null } } })
  applyDaemonCapabilities({ snapshot: true, entries: { 'mini:testing': { terminalInputAllowed: true, transport: null } } })
  assert.equal(effectiveTerminalInputAllowed(agent({ route_daemon_key: 'gone:testing' })), true, 'a key absent from the snapshot is dropped')
})

test('a null entry drops the daemon', () => {
  clearDaemonCapabilities()
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': { terminalInputAllowed: false, transport: null } } })
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': null } })
  assert.equal(effectiveTerminalInputAllowed(agent()), true)
})

test("a daemon-down entry shows the outage over an agent's own healthy row", () => {
  // The server no longer resends a healthy row for a daemon flip, so the row
  // still holds the agent's own watch-attached health while its daemon is down.
  clearDaemonCapabilities()
  const healthy = agent({ metadata: { activityHealth: { state: 'ok', boundary: 'watch-attached', ts: '2026-10-25T09:40:00Z', lastKnownGoodAt: '2026-10-25T09:40:00Z' } } })
  assert.equal(formatFleetAgentActivityHealthForAgent(healthy), '', 'healthy before the outage')
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': { terminalInputAllowed: false, transport: { state: 'unavailable', boundary: 'transport-disconnected', ts: '2026-10-25T09:44:28Z', lastConnectedAt: '2026-10-25T09:00:00Z' } } } })
  assert.match(formatFleetAgentActivityHealthForAgent(healthy), /activity unavailable/)
  assert.equal(effectiveAgentMetadata(healthy).activityHealth.lastKnownGoodAt, '2026-10-25T09:00:00Z', 'aged from the daemon\'s last connection')
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': { terminalInputAllowed: true, transport: { state: 'ok', boundary: 'transport-connected', ts: '2026-10-25T09:45:10Z', lastConnectedAt: '2026-10-25T09:45:10Z' } } } })
  assert.equal(effectiveAgentMetadata(healthy).activityHealth.boundary, 'watch-attached', 'own health again after the hello')
})
