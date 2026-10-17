import assert from 'node:assert/strict'
import test from 'node:test'

import { createAgentRuntimeStatusStore, HOSTED_TURN_AWAKE_MS } from '../server/lib/agent-runtime-status.mjs'
import { summarizeFleetRosterTruth } from '../server/lib/fleet-roster-truth.mjs'
import { fleetRosterCategory, runtimeStatusForAgent } from '../shared/fleet-runtime-status.mjs'

test('hosted turns renew the 30-minute deadline, ignore an older Stop, expire and preserve local daemon evidence', () => {
  let clock = 1000000
  const timers = [], expired = [], changes = []
  const store = createAgentRuntimeStatusStore({ now: () => clock, onChange: id => changes.push(id), onHostedExpiry: (id, at) => expired.push([id, at]),
    schedule: (fn, delay) => { const t = { fn, delay }; timers.push(t); return t }, cancel: t => { t.cancelled = true } })
  const cloud = { id: 'fleet:cloud' }, local = { id: 'fleet:local' }
  store.markAlive(local.id, 'daemon-liveness')
  assert.equal(timers.length, 0, 'local evidence does not gain an expiry timer')
  store.reportHostedTurn(cloud.id, 'start', 'prompt-1')
  assert.equal(store.project(cloud).status, 'awake')
  assert.equal(timers.at(-1).delay, 30 * 60 * 1000)
  const first = timers.at(-1)
  clock += 600000
  store.reportHostedTurn(cloud.id, 'start', 'prompt-2')
  assert.equal(first.cancelled, true)
  assert.deepEqual(store.reportHostedTurn(cloud.id, 'end', 'prompt-1'), { applied: false })
  clock += HOSTED_TURN_AWAKE_MS - 1
  assert.equal(store.project(cloud).status, 'awake')
  clock++
  assert.equal(store.project(cloud).status, 'hibernating', 'projection is correct even before delayed timer executes')
  assert.deepEqual(store.aliveAgentIds(), [local.id])
  timers.at(-1).fn()
  assert.equal(store.evidenceFor(cloud.id).liveness_source, 'hosted-turn-expired')
  assert.deepEqual(expired, [[cloud.id, clock]])
  assert.equal(store.project(local).status, 'awake')
  store.reportHostedTurn(cloud.id, 'start', 'prompt-3')
  store.reportHostedTurn(cloud.id, 'end', 'prompt-3')
  assert.equal(store.project(cloud).status, 'hibernating')
  assert.equal(timers.at(-1).cancelled, true)
  assert.deepEqual(store.reportHostedTurn(cloud.id, 'end', 'prompt-3'), { applied: false })
  assert.throws(() => store.reportHostedTurn(cloud.id, 'start', undefined), /Invalid/)
  assert.ok(changes.includes(cloud.id))
})

test('runtimeStatusForAgent preserves a valid discriminated state', () => {
  const state = { kind: 'human', status: 'here', activity: 'viewing' }
  assert.deepEqual(runtimeStatusForAgent({
    id: 'fleet:skip',
    human: true,
    runtime_status: state,
  }), state)
})

test('runtimeStatusForAgent rejects invalid kind/status pairs', () => {
  assert.throws(
    () => runtimeStatusForAgent({
      id: 'fleet:skip',
      human: true,
      runtime_status: { kind: 'human', status: 'awake' },
    }),
    /human→here\|away/,
  )
  assert.throws(
    () => runtimeStatusForAgent({
      id: 'fleet:agent',
      runtime_status: { kind: 'ai', status: 'away' },
    }),
    /ai→awake\|hibernating\|dead/,
  )
})

test('unstamped rows get a valid kind-specific conservative state', () => {
  assert.deepEqual(
    runtimeStatusForAgent({ id: 'fleet:human', human: true }),
    { kind: 'human', status: 'away', activity: 'unknown', reason: null },
  )
  assert.deepEqual(
    runtimeStatusForAgent({ id: 'fleet:ai' }),
    { kind: 'ai', status: 'hibernating', activity: 'unknown', reason: null },
  )
})

test('human projection follows explicit browser presence, not last_seen age', () => {
  let now = Date.parse('2026-07-28T12:00:00.000Z')
  const store = createAgentRuntimeStatusStore({ now: () => now })
  const human = {
    id: 'fleet:skip',
    human: true,
    last_seen: '1999-01-01T00:00:00.000Z',
  }

  assert.deepEqual(
    { kind: store.project(human).kind, status: store.project(human).status },
    { kind: 'human', status: 'away' },
  )
  store.markHumanPresence(human.id, 'here', 'browser-connections-0-to-1', { atMs: now })
  assert.deepEqual(
    { kind: store.project(human).kind, status: store.project(human).status },
    { kind: 'human', status: 'here' },
  )
  now += 24 * 60 * 60 * 1000
  assert.equal(store.project(human).status, 'here')
  store.markHumanPresence(human.id, 'away', 'browser-connections-1-to-0', { atMs: now })
  assert.equal(store.project(human).status, 'away')
})

test('repeated liveness evidence updates authority without broadcasting unchanged status', () => {
  let now = Date.parse('2026-07-28T12:00:00.000Z')
  const changed = []
  const store = createAgentRuntimeStatusStore({
    now: () => now,
    onChange: agentId => changed.push(agentId),
  })

  store.markAlive('fleet:agent', 'snapshot', { atMs: now, report_seq: 1 })
  now += 30_000
  store.markAlive('fleet:agent', 'snapshot', { atMs: now, report_seq: 2 })
  assert.deepEqual(changed, ['fleet:agent'])
  assert.equal(store.evidenceFor('fleet:agent').liveness_report_seq, 2)

  now += 30_000
  store.markNotAlive('fleet:agent', 'snapshot', { atMs: now, report_seq: 3 })
  now += 30_000
  store.markNotAlive('fleet:agent', 'snapshot', { atMs: now, report_seq: 4 })
  assert.deepEqual(changed, ['fleet:agent', 'fleet:agent'])
  assert.equal(store.evidenceFor('fleet:agent').liveness_report_seq, 4)
})

test('fleet-table summary rows preserve hydrated runtime_status', () => {
  const runtimeStatus = {
    kind: 'ai',
    status: 'hibernating',
    route: { daemon_key: 'mini:testing' },
    route_state: 'daemon-disconnected',
    route_reason: 'daemon-disconnected',
  }
  const agent = {
    id: 'fleet:unavailable',
    friendly_name: 'unavailable-agent',
    runtime_status: runtimeStatus,
    metadata: {},
  }

  const summary = summarizeFleetRosterTruth({
    roster: [agent],
    matched: [agent],
    limit: 1,
    now: Date.now(),
  })

  assert.equal(summary.agents[0].status, 'hibernating')
  assert.deepEqual(summary.agents[0].runtime_status, runtimeStatus)
})

test('fleetRosterCategory counts a dead human as dead, not hibernating', () => {
  // The runtime pair cannot say human→dead, so without the dead-first branch
  // the 860 dead humans on the live fleet total as hibernating (tail-11).
  assert.equal(fleetRosterCategory({ id: 'fleet:ex', human: true, dead: true }), 'dead')
  assert.equal(
    fleetRosterCategory({ id: 'fleet:ex', human: true, dead: true, runtime_status: { kind: 'human', status: 'away', activity: 'unknown' } }),
    'dead',
  )
  // Controls: the living keep their categories.
  assert.equal(
    fleetRosterCategory({ id: 'fleet:skip', human: true, runtime_status: { kind: 'human', status: 'here', activity: 'viewing' } }),
    'awake',
  )
  assert.equal(fleetRosterCategory({ id: 'fleet:skip', human: true }), 'hibernating')
  assert.equal(fleetRosterCategory({ id: 'fleet:ai', runtime_status: { kind: 'ai', status: 'awake', activity: 'unknown' } }), 'awake')
})
