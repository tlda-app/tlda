import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { FleetTransportOutbox } from './fleet-transport-outbox.mjs'

test('the outbox says when its next waiting row is due, so a flush that finds nothing due can come back for it', () => {
  const outbox = new FleetTransportOutbox(new Database(':memory:'))
  assert.equal(outbox.nextAttemptDelayMs('fleet:a'), null, 'nothing waiting')
  outbox.enqueue({ operationId: 'op-1', agentId: 'fleet:a', type: 'kill-session', params: { agent: 'x' } })
  assert.equal(outbox.nextAttemptDelayMs('fleet:a'), 0, 'a new row is due at once')
  outbox.markAttempt('op-1')
  assert.equal(outbox.nextAttemptDelayMs('fleet:a'), null, 'a row in flight is not waiting')
  const now = Date.now()
  outbox.markFailure('op-1', new Error('deadline'), { retryable: true })
  const wait = outbox.nextAttemptDelayMs('fleet:a', now)
  assert.ok(wait > 900 && wait <= 1100, `the retry is due about a second later, not lost: ${wait}`)
  assert.equal(outbox.dueRows({ agentId: 'fleet:a' }).length, 0, 'and it is not due yet, which is when the old timer looked')
  outbox.markAttempt('op-1')
  outbox.markAccepted('op-1', { ok: true })
  assert.equal(outbox.nextAttemptDelayMs('fleet:a'), null, 'an accepted row is not waiting')
})
