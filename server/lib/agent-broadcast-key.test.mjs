import assert from 'node:assert/strict'
import test from 'node:test'
import { agentRowChanged, seedAgentKeys, stableAgentKey } from './agent-broadcast-key.mjs'

// A row in the broadcast's shape: the volatile stamps are the projection time
// (runtime_status.updated_at) and the activity-health heartbeat (ts,
// lastKnownGoodAt), carried both in runtime evidence and in metadata.
function row(id, { at = '2026-10-25T09:00:00.000Z', status = 'hibernating', lastSeen = '2026-10-24T22:00:00.000Z', state = 'ok', activity = 'unknown' } = {}) {
  const health = { state, boundary: 'transport-connected', reason: 'daemon websocket connected', ts: at, lastKnownGoodAt: at, lastActivityAt: '2026-10-23T22:39:04.648Z' }
  return {
    id, friendly_name: id.slice(6), dead: false, human: false, last_seen: lastSeen,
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
