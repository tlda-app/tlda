import assert from 'node:assert/strict'
import test from 'node:test'

import { summarizeFleetRosterTruth } from './fleet-roster-truth.mjs'
import { fleetTableLabelsForAgent } from './fleet-roster-page.mjs'

test('unknown liveness is displayed and counted separately from a confirmed absent process', () => {
  const observed = '2026-10-21T18:40:00.000Z'
  const unknown = { id: 'fleet:unknown', runtime_status: { kind: 'ai', status: 'hibernating', reason: 'no-current-positive-runtime-evidence', evidence: { liveness: 'unknown', liveness_reason: 'daemon has not reported process state', liveness_at: observed } } }
  const absent = { id: 'fleet:absent', runtime_status: { kind: 'ai', status: 'hibernating', evidence: { liveness: 'dead', liveness_at: observed } } }
  const noEvidence = { id: 'fleet:no-evidence' }
  const result = summarizeFleetRosterTruth({ roster: [unknown, absent, noEvidence], now: Date.parse('2026-10-21T19:00:00.000Z') })
  assert.deepEqual(result.agents.map(row => row.status), ['unknown', 'hibernating', 'unknown'])
  assert.equal(result.totals.unknown, 2)
  assert.equal(result.totals.hibernating, 1)
  assert.equal(result.agents[0].runtime_status.evidence.liveness_reason, 'daemon has not reported process state')
  assert.equal(result.agents[0].runtime_status.evidence.liveness_at, observed)
  assert.equal(result.agents[2].runtime_status, null)
  assert.ok(fleetTableLabelsForAgent(unknown).includes('unknown'))
  assert.ok(!fleetTableLabelsForAgent(unknown).includes('hibernating'))
  assert.ok(fleetTableLabelsForAgent(absent).includes('hibernating'))
})

test('fleet table rows expose bot category without duplicating friendly name as a label', () => {
  const result = summarizeFleetRosterTruth({
    roster: [{
      id: 'fleet:todd',
      friendly_name: 'todd',
      labels: ['bot'],
      last_seen: '2026-08-06T19:00:00.000Z',
      metadata: { model: 'todd', kind: 'bot' },
      runtime_status: { kind: 'ai', status: 'awake' },
    }],
    now: new Date('2026-08-06T19:01:00.000Z').getTime(),
  })

  assert.deepEqual(result.agents[0].labels, ['bot'])
  assert.equal(result.agents[0].name, 'todd')
  assert.equal(result.agents[0].model, 'todd')
})

test('fleet table rows retain human identity used by automation consumers', () => {
  const result = summarizeFleetRosterTruth({
    roster: [{
      id: 'fleet:skip',
      friendly_name: 'skip',
      human: true,
      runtime_status: { kind: 'human', status: 'here' },
    }],
  })

  assert.equal(result.agents[0].human, true)
})

test('fleet table rows retain native subagent parent identity used by lifecycle automation', () => {
  const result = summarizeFleetRosterTruth({
    roster: [{
      id: 'fleet:child',
      friendly_name: 'chief:child',
      parent_agent_id: 'fleet:chief',
      runtime_status: { kind: 'ai', status: 'awake' },
    }],
  })

  assert.equal(result.agents[0].parent_agent_id, 'fleet:chief')
})

test('fleet table resolves a retired model alias to the current name in rows and counts', () => {
  const result = summarizeFleetRosterTruth({
    roster: [
      { id: 'fleet:old', friendly_name: 'old', metadata: { model: 'muse-meta' }, runtime_status: { kind: 'ai', status: 'awake' } },
      { id: 'fleet:new', friendly_name: 'new', metadata: { model: 'muse' }, runtime_status: { kind: 'ai', status: 'awake' } },
    ],
  })

  assert.equal(result.agents[0].model, 'muse')
  assert.equal(result.agents[1].model, 'muse')
  assert.deepEqual(result.summary.models, [{ value: 'muse', count: 2 }])
})
