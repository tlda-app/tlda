import test from 'node:test'
import assert from 'node:assert/strict'
import { confirmedMintAgent, mintOutcome } from '../src/fleet/mint-outcome.ts'

const agent = { id: 'fleet:reserved', friendly_name: 'reserved-name', metadata: { model: 'model' } }

test('a reserved shell, same-name row, or new human cannot complete a pending mint', () => {
  const pending = mintOutcome({ ok: true, async: true, status: 'pending', mailbox_id: 'mailbox', agent_id: agent.id })
  for (const row of [agent, { ...agent, metadata: { shell: true } }, { ...agent, human: true }, { ...agent, id: 'other' }]) {
    assert.equal(confirmedMintAgent(pending, [row]), undefined)
  }
})

test('only the completed request identity reconciles, including a server-assigned collision name', () => {
  const outcome = mintOutcome({ status: 'completed', agent_id: agent.id, assigned_name: agent.friendly_name })
  assert.equal(outcome.assignedName, 'reserved-name')
  assert.equal(confirmedMintAgent(outcome, [{ ...agent, id: 'other' }, agent]), agent)
  for (const row of [{ ...agent, human: true }, { ...agent, dead: true }, { ...agent, metadata: { shell: true } }]) {
    assert.equal(confirmedMintAgent(outcome, [row]), undefined)
  }
})

test('a real launch failure retains its reason and never reconciles with another row', () => {
  const failed = mintOutcome({ status: 'failed', agent_id: agent.id, error: 'Project has no local source directory' })
  assert.equal(failed.status, 'error')
  assert.match(failed.errorMessage!, /no local source directory/)
  assert.equal(confirmedMintAgent(failed, [agent]), undefined)
  assert.equal(mintOutcome({ ok: false, reason: 'launch-refused' }).errorMessage, 'launch-refused')
})

test('queued, unknown and expired requests remain unconfirmed rather than failed or successful', () => {
  for (const response of [{ ok: true, queued: true }, { status: 'unknown' }, { status: 'expired', error: 'deadline exceeded' }, { status: 'failed', expired: true }]) {
    const outcome = mintOutcome(response)
    assert.equal(outcome.status, 'unconfirmed')
    assert.match(outcome.errorMessage!, /not confirmed/)
    assert.equal(confirmedMintAgent(outcome, [agent]), undefined)
  }
})
