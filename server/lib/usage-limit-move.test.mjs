import { test } from 'node:test'
import assert from 'node:assert/strict'

import { limitEvidenceAgents, limitedAccounts, usageLimitMoveTarget } from './usage-limit-move.mjs'

const limit = { at: '2026-11-24T05:01:00.000Z', text: "You've hit your 5-hour limit · resets 11am" }
const agent = { id: 'fleet:limited', usage_limit: limit }
const choices = {
  ok: true,
  harness: 'claude',
  current: 'max',
  accounts: [{ name: 'max', available: true }, { name: 'team', available: true }],
}

test('a limited agent with a native session and another available account is offered that account', () => {
  assert.equal(usageLimitMoveTarget({ agent, choices }), 'team')
})

test('no native session: the daemon offers no accounts, so nothing is offered', () => {
  const refused = { ok: true, harness: 'codex', accounts: [], current: null, reason: 'Account selection requires an existing Claude-native session' }
  assert.equal(usageLimitMoveTarget({ agent, choices: refused }), null)
})

test('the other account is limited: an agent on it is limited now, so nothing is offered', async () => {
  const others = [
    { id: 'fleet:other', usage_limit: limit, runtime_status: { status: 'awake' } },
    { id: 'fleet:fine', usage_limit: null },
  ]
  const asked = []
  const limited = await limitedAccounts(limitEvidenceAgents(others, agent.id), async other => {
    asked.push(other.id)
    return { current: 'team' }
  })
  assert.deepEqual(asked, ['fleet:other'], 'only limited agents are asked about their account')
  assert.equal(usageLimitMoveTarget({ agent, choices, limited }), null)
})

test('an account is not counted limited by a hibernating, dead or unanswered agent', async () => {
  const others = [
    { id: 'fleet:asleep', usage_limit: limit, runtime_status: { status: 'hibernating' } },
    { id: 'fleet:gone', usage_limit: limit, dead: true },
    { id: 'fleet:unreachable', usage_limit: limit },
  ]
  const limited = await limitedAccounts(limitEvidenceAgents(others, agent.id), async () => { throw new Error('No fleet-daemon connected') })
  assert.equal(limited.size, 0)
  assert.equal(usageLimitMoveTarget({ agent, choices, limited }), 'team')
})

test('an agent that is not limited, or an unavailable other account, is offered nothing', () => {
  assert.equal(usageLimitMoveTarget({ agent: { id: 'fleet:fine', usage_limit: null }, choices }), null)
  assert.equal(usageLimitMoveTarget({ agent: { ...agent, dead: true }, choices }), null)
  const noToken = { ...choices, accounts: [{ name: 'max', available: true }, { name: 'team', available: false, reason: 'no OAuth token' }] }
  assert.equal(usageLimitMoveTarget({ agent, choices: noToken }), null)
})

// An agent whose daemon reports no recorded account is no evidence about any
// account, and is offered nothing: there is no known account to move it from.
test('a reply with no recorded account says nothing about any account and offers nothing', async () => {
  const unrecorded = { ok: false, harness: 'claude', accounts: [], current: null, error: 'other has no recorded Claude account' }
  const limited = await limitedAccounts([{ id: 'fleet:other', usage_limit: limit }], async () => unrecorded)
  assert.equal(limited.size, 0)
  assert.equal(usageLimitMoveTarget({ agent, choices: unrecorded }), null)
  // Even a reply that still lists accounts is not read past its error.
  assert.equal(usageLimitMoveTarget({ agent, choices: { ...choices, ok: false, current: 'max', error: 'x' } }), null)
})

test('the limit is attributed to the limited agent\'s recorded account', async () => {
  const limited = await limitedAccounts([{ id: 'fleet:on-team', usage_limit: limit }], async () => ({ ...choices, current: 'team' }))
  assert.deepEqual([...limited], ['team'])
  assert.equal(usageLimitMoveTarget({ agent: { id: 'fleet:on-team', usage_limit: limit }, choices: { ...choices, current: 'team' }, limited }), 'max')
})
