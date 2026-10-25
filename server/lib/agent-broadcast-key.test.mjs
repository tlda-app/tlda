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
