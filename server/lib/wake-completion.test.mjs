import assert from 'node:assert/strict'
import test from 'node:test'

import { deliverWakeCompletion } from './wake-completion.mjs'

const entry = { kind: 'spawn', id: 'mbx-1', ownerId: 'fleet:caller', status: 'completed', meta: { name: 'sleeper' }, result: { label: 'sleeper', resumed: true } }

function recordingLog() {
  const errors = []
  return { errors, log: { error: (line) => errors.push(line) } }
}

test('a late wake outcome is messaged to the caller alone', async () => {
  const sent = []
  const delivered = await deliverWakeCompletion(entry, { operationId: 'op-1', chat: async (...args) => { sent.push(args) } })
  assert.equal(delivered, true)
  assert.equal(sent.length, 1)
  const [from, to, text, metadata] = sent[0]
  assert.equal(from, 'fleet:tlda')
  assert.equal(to, 'fleet:caller')
  assert.match(text, /^\*\*wake completed\*\* — `sleeper`\.\n\nprocess started\. sleeper hears about its unread mail through its channel; each message shows `delivered` once it has\.\n\noperation: `op-1`/)
  assert.equal(metadata.already_alive, false)
  assert.equal(metadata.operation_id, 'op-1')
})

test('a completion message that cannot be written is logged loudly with what it would have said', async () => {
  for (const chat of [async () => { throw new Error('database is locked') }, () => { throw new Error('database is locked') }]) {
    const { errors, log } = recordingLog()
    const delivered = await deliverWakeCompletion(entry, { operationId: 'op-2', chat, log })
    assert.equal(delivered, false)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /could not message fleet:caller the outcome of wake operation op-2 \(sleeper: process started\. .*\): database is locked/)
  }
})

test('nothing is sent for a wake that did not complete', async () => {
  let sent = 0
  assert.equal(await deliverWakeCompletion({ ...entry, status: 'failed' }, { operationId: 'op-3', chat: async () => { sent += 1 } }), false)
  assert.equal(sent, 0)
})
