import assert from 'node:assert/strict'
import test from 'node:test'
import { sendFleetPush } from './fleet-socket-access.mjs'
import { agentRowChanged, agentRowToSend, changedDaemonCapabilities, createOutageRowLedger, createRoutedDaemonKeys, daemonCapabilityEntries, routedDaemonKeySet, seedAgentKeys, sendDaemonCapabilities, stableAgentKey } from './agent-broadcast-key.mjs'
import { createDaemonTransport } from './daemon-transport.mjs'

// A row in the broadcast's shape: the volatile stamps are the projection time
// (runtime_status.updated_at) and the activity-health heartbeat (ts,
// lastKnownGoodAt), carried both in runtime evidence and in metadata.
function row(id, { at = '2026-10-25T09:00:00.000Z', status = 'hibernating', lastSeen = '2026-10-24T22:00:00.000Z', state = 'ok', activity = 'unknown', boundary = 'watch-attached', terminalInputAllowed = true } = {}) {
  const health = { state, boundary, reason: 'agent watch', ts: at, lastKnownGoodAt: at, lastActivityAt: '2026-10-23T22:39:04.648Z' }
  return {
    id, friendly_name: id.slice(6), dead: false, human: false, last_seen: lastSeen, terminalInputAllowed,
    runtime_status: { kind: 'ai', status, activity, reason: 'no-current-positive-runtime-evidence', updated_at: at, evidence: { liveness: 'unknown', activity_health: { ...health } } },
    metadata: { kind: 'claude', activityHealth: { ...health } },
  }
}

test('rows that differ only in volatile stamps have the same key', () => {
  assert.equal(stableAgentKey(row('fleet:a', { at: '2026-10-25T09:00:00Z' })), stableAgentKey(row('fleet:a', { at: '2026-10-25T09:11:01Z' })))
})

test('a real change gives a different key: status, last_seen, activity or health state', () => {
  const base = stableAgentKey(row('fleet:a'))
  assert.notEqual(stableAgentKey(row('fleet:a', { status: 'awake' })), base)
  assert.notEqual(stableAgentKey(row('fleet:a', { lastSeen: '2026-10-25T09:10:00Z' })), base)
  assert.notEqual(stableAgentKey(row('fleet:a', { activity: 'working' })), base)
  assert.notEqual(stableAgentKey(row('fleet:a', { state: 'unavailable' })), base)
})

test('the key leaves the row itself untouched', () => {
  const r = row('fleet:a')
  const before = JSON.stringify(r)
  stableAgentKey(r)
  assert.equal(JSON.stringify(r), before)
})

test('after boot seeding, a re-declare that changes nothing broadcasts nothing; a real change still does', () => {
  const lastKeys = new Map()
  const roster = Array.from({ length: 50 }, (_, i) => row(`fleet:a${i}`, { at: '2026-10-25T09:00:00Z' }))
  seedAgentKeys(lastKeys, roster)
  // The daemons re-declare everyone after the restart: new stamps, same agents.
  const redeclared = roster.map(r => row(r.id, { at: '2026-10-25T09:11:01Z' }))
  redeclared[7] = row('fleet:a7', { at: '2026-10-25T09:11:01Z', status: 'awake' })
  const changed = redeclared.filter(r => agentRowChanged(lastKeys, r)).map(r => r.id)
  assert.deepEqual(changed, ['fleet:a7'])
  // And the awake row is now the last one sent.
  assert.equal(agentRowChanged(lastKeys, row('fleet:a7', { at: '2026-10-25T09:12:00Z', status: 'awake' })), false)
})

test('without seeding, the same re-declare would broadcast every row', () => {
  const lastKeys = new Map()
  const redeclared = Array.from({ length: 50 }, (_, i) => row(`fleet:a${i}`))
  assert.equal(redeclared.filter(r => agentRowChanged(lastKeys, r)).length, 50)
})

test('for unavailable or unknown health the stamps stay in the key; only ok health drops them', () => {
  // The directory shows how long ago lastKnownGoodAt was for non-ok health.
  const unavailable = (at, good) => {
    const r = row('fleet:a', { state: 'unavailable', at })
    r.runtime_status.evidence.activity_health.lastKnownGoodAt = good
    r.metadata.activityHealth.lastKnownGoodAt = good
    return r
  }
  assert.notEqual(stableAgentKey(unavailable('09:01', '08:00')), stableAgentKey(unavailable('09:01', '08:59')))
  assert.notEqual(stableAgentKey(row('fleet:a', { state: 'unknown', at: '09:00' })), stableAgentKey(row('fleet:a', { state: 'unknown', at: '09:05' })))
  assert.equal(stableAgentKey(row('fleet:a', { state: 'ok', at: '09:00' })), stableAgentKey(row('fleet:a', { state: 'ok', at: '09:05' })))
})

test('a change waiting to be broadcast when seeding happens is not recorded as sent', () => {
  const lastKeys = new Map()
  // The store read for seeding already includes fleet:a1's change, which
  // triggered this first broadcast and is still pending.
  const storeNow = [row('fleet:a0'), row('fleet:a1', { status: 'awake' }), row('fleet:a2')]
  const pending = new Set(['fleet:a1'])
  seedAgentKeys(lastKeys, storeNow, id => pending.has(id))
  assert.equal(agentRowChanged(lastKeys, row('fleet:a1', { status: 'awake' })), true, 'the pending change still goes out')
  assert.equal(agentRowChanged(lastKeys, row('fleet:a0', { at: '2026-10-25T09:30:00Z' })), false, 'unchanged agents stay quiet')
})

test('a recovery from an uncleared incident broadcasts, though raw health stays ok', () => {
  // Raw health ok at 09:00, with an uncleared incident raised at 09:01: the
  // projection shows unavailable. The healthy stamp then moves to 09:02, which
  // makes the projection ok again: that is a change the reader must see.
  const withIncident = (at) => {
    const r = row('fleet:a', { state: 'ok', at })
    r.metadata.activityHealthIncidents = {
      'fleet:a|watch': { state: 'unavailable', boundary: 'watch-stat-failed', raisedAt: '2026-10-25T09:01:00Z', clearedAt: null },
    }
    return r
  }
  const lastKeys = new Map()
  assert.equal(agentRowChanged(lastKeys, withIncident('2026-10-25T09:00:00Z')), true)
  assert.equal(agentRowChanged(lastKeys, withIncident('2026-10-25T09:02:00Z')), true, 'the recovery is broadcast')
  // Without an uncleared incident, the same move is heartbeat noise.
  const quiet = new Map()
  agentRowChanged(quiet, row('fleet:b', { state: 'ok', at: '2026-10-25T09:00:00Z' }))
  assert.equal(agentRowChanged(quiet, row('fleet:b', { state: 'ok', at: '2026-10-25T09:02:00Z' })), false)
})


test('a transport-only daemon flip sends one daemon-capabilities entry and zero rows', () => {
  // Before: daemon connected; every agent carries transport-connected health
  // and terminalInputAllowed. After a disconnect the store holds
  // transport-disconnected health, a transport incident, and the flag is false.
  const connected = id => row(id, { boundary: 'transport-connected', terminalInputAllowed: true })
  const disconnected = id => {
    const r = row(id, { boundary: 'transport-disconnected', state: 'unavailable', at: '2026-10-25T09:44:28Z', terminalInputAllowed: false })
    r.metadata.activityHealthIncidents = {
      [`${id}|transport`]: { state: 'unavailable', boundary: 'transport-disconnected', raisedAt: '2026-10-25T09:44:28Z', clearedAt: null },
    }
    return r
  }
  const ids = Array.from({ length: 50 }, (_, i) => `fleet:a${i}`)
  const lastKeys = new Map()
  seedAgentKeys(lastKeys, ids.map(connected))
  assert.equal(ids.map(disconnected).filter(r => agentRowChanged(lastKeys, r)).length, 0, 'no row is resent for the disconnect')
  assert.equal(ids.map(connected).filter(r => agentRowChanged(lastKeys, r)).length, 0, 'nor for the reconnect')

  const lastCaps = new Map()
  const up = { 'mini:testing': { terminalInputAllowed: true, transport: { state: 'ok', boundary: 'transport-connected', ts: '09:00' } } }
  const down = { 'mini:testing': { terminalInputAllowed: false, transport: { state: 'unavailable', boundary: 'transport-disconnected', ts: '09:44' } } }
  assert.deepEqual(Object.keys(changedDaemonCapabilities(lastCaps, up)), ['mini:testing'])
  assert.deepEqual(changedDaemonCapabilities(lastCaps, up), {}, 'an unchanged daemon sends nothing')
  assert.deepEqual(changedDaemonCapabilities(lastCaps, down), down, 'the flip is one entry')
})

test("an agent's own health change still sends its row, transport or not", () => {
  const lastKeys = new Map()
  agentRowChanged(lastKeys, row('fleet:a', { boundary: 'transport-connected' }))
  assert.equal(agentRowChanged(lastKeys, row('fleet:a', { boundary: 'watch-stat-failed', state: 'unavailable' })), true)
  assert.equal(agentRowChanged(lastKeys, row('fleet:a', { boundary: 'watch-stat-failed', state: 'unavailable', status: 'awake' })), true)
})

test('a retired daemon is sent as a removal', () => {
  const lastCaps = new Map()
  changedDaemonCapabilities(lastCaps, { 'mini:testing': { terminalInputAllowed: true, transport: null }, 'air:testing': { terminalInputAllowed: true, transport: null } })
  assert.deepEqual(changedDaemonCapabilities(lastCaps, { 'mini:testing': { terminalInputAllowed: true, transport: null } }), { 'air:testing': null })
  assert.deepEqual(changedDaemonCapabilities(lastCaps, { 'mini:testing': { terminalInputAllowed: true, transport: null } }), {}, 'sent once')
})

test('the map goes where agent rows go: through the fleet push gate', () => {
  const socket = fields => ({ readyState: 1, frames: [], send(f) { this.frames.push(f) }, ...fields })
  // Fleet authentication off: every fleet socket gets rows, so every one gets the map.
  const open = socket({ _fleetAccess: { required: false, active: true } })
  const legacy = socket({})
  // Authentication on, socket mid-rebind (login in progress): rows are held, so is the map.
  const rebinding = socket({ _fleetAccess: { required: true, active: false } })
  const closed = socket({ readyState: 3 })
  sendDaemonCapabilities([open, legacy, rebinding, closed], { snapshot: false, entries: { 'mini:testing': null } }, sendFleetPush)
  assert.equal(open.frames.length, 1)
  assert.equal(legacy.frames.length, 1)
  assert.equal(rebinding.frames.length, 0)
  assert.equal(closed.frames.length, 0)
  assert.deepEqual(JSON.parse(open.frames[0]), { event: 'daemon-capabilities', data: { snapshot: false, entries: { 'mini:testing': null } } })
})

test('the map names only daemons that route a live agent', () => {
  const rows = [{ id: 'fleet:a', route_daemon_key: 'mini:testing' }, { id: 'fleet:b', route_daemon_key: 'mini:testing' }, { id: 'fleet:c', route_daemon_key: null }]
  const entries = daemonCapabilityEntries(routedDaemonKeySet(rows), key => ({ terminalInputAllowed: key === 'mini:testing', transport: null }))
  assert.deepEqual(entries, { 'mini:testing': { terminalInputAllowed: true, transport: null } }, 'a connected daemon with no agents is not named')
  const lastCaps = new Map()
  changedDaemonCapabilities(lastCaps, entries)
  assert.deepEqual(changedDaemonCapabilities(lastCaps, daemonCapabilityEntries(routedDaemonKeySet([]), () => ({}))), { 'mini:testing': null }, 'its last agent leaving drops it')
})

test("a daemon flip through the server's real transport projection resends no rows", () => {
  // An agent with its own watch-attached health, on a daemon that has said hello.
  const transport = createDaemonTransport()
  transport.record('mini:testing', { state: 'ok', boundary: 'transport-connected', reason: 'daemon websocket connected', ts: '2026-10-25T09:00:00.000Z' })
  const stored = id => ({ ...row(id, { boundary: 'watch-attached' }), route_daemon_key: 'mini:testing' })
  const ids = Array.from({ length: 20 }, (_, i) => `fleet:w${i}`)
  const lastKeys = new Map()
  seedAgentKeys(lastKeys, ids.map(stored))

  transport.record('mini:testing', { state: 'unavailable', boundary: 'transport-disconnected', reason: 'daemon websocket closed', ts: '2026-10-25T09:44:28.000Z' })
  assert.equal(transport.projectAgent(stored('fleet:w0')).metadata.activityHealth.boundary, 'transport-disconnected', 'the projection really does change while the daemon is down')
  assert.equal(ids.map(stored).filter(r => agentRowToSend(lastKeys, r, transport.projectAgent)).length, 0, 'no row is resent for the disconnect')
  transport.record('mini:testing', { state: 'ok', boundary: 'transport-connected', reason: 'daemon websocket connected', ts: '2026-10-25T09:45:10.000Z' })
  assert.equal(ids.map(stored).filter(r => agentRowToSend(lastKeys, r, transport.projectAgent)).length, 0, 'nor for the hello')

  // A real change to one agent still goes out, projected.
  const changed = { ...stored('fleet:w3'), runtime_status: { ...stored('fleet:w3').runtime_status, status: 'awake' } }
  transport.record('mini:testing', { state: 'unavailable', boundary: 'transport-disconnected', reason: 'daemon websocket closed', ts: '2026-10-25T10:00:00.000Z' })
  const sent = agentRowToSend(lastKeys, changed, transport.projectAgent)
  assert.equal(sent?.id, 'fleet:w3')
  assert.equal(sent.metadata.activityHealth.boundary, 'transport-disconnected', 'and carries the current projection')
})

test("a daemon whose last agent is retired leaves the map once the death invalidates the cache", async () => {
  let alive = [{ id: 'fleet:only', route_daemon_key: 'air:testing' }, { id: 'fleet:m', route_daemon_key: 'mini:testing' }]
  let reads = 0
  const routed = createRoutedDaemonKeys(async () => { reads += 1; return alive })
  const entry = () => ({ terminalInputAllowed: true, transport: null })
  const lastCaps = new Map()
  changedDaemonCapabilities(lastCaps, daemonCapabilityEntries(await routed.get(), entry))
  await routed.get()
  assert.equal(reads, 1, 'the roster is read once and then served from memory')

  alive = alive.filter(agent => agent.id !== 'fleet:only') // retired: markDead
  assert.deepEqual(changedDaemonCapabilities(lastCaps, daemonCapabilityEntries(await routed.get(), entry)), {}, 'until invalidated, the cached set still names it')
  routed.invalidate() // what the server does at markDead and markAlive
  assert.deepEqual(changedDaemonCapabilities(lastCaps, daemonCapabilityEntries(await routed.get(), entry)), { 'air:testing': null }, 'after the death it is sent as a removal')
  assert.equal(reads, 2)

  alive = [...alive, { id: 'fleet:only', route_daemon_key: 'air:testing' }] // reanimated: markAlive
  routed.invalidate()
  assert.deepEqual(Object.keys(changedDaemonCapabilities(lastCaps, daemonCapabilityEntries(await routed.get(), entry))), ['air:testing'], 'a revival names it again')
})

test('a row sent before its daemon\'s first hello is sent again at that hello', () => {
  const transport = createDaemonTransport()
  const ledger = createOutageRowLedger()
  const row = { id: 'fleet:n1', route_daemon_key: 'mini:testing', metadata: { activityHealth: { state: 'ok', boundary: 'watch-attached' } } }
  ledger.noteSent(transport.projectAgent(row))
  assert.deepEqual(ledger.takeForHello('mini:testing'), ['fleet:n1'], 'it showed "not connected since restart" and must be replaced')
})
