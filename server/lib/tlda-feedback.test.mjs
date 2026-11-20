import test from 'node:test'
import assert from 'node:assert/strict'
import * as feedback from './tlda-feedback.mjs'
import { broadcastSignal } from './sync-rooms.mjs'

test('passive feedback pauses for hibernating subscribers and resumes without replacing subscriptions', async () => {
  const subscriptions = [{ owner: 'fleet:sleeper', doc: 'deck' }, { owner: 'fleet:person', doc: 'deck' }]
  let status = 'hibernating'
  const messages = []
  feedback.configure({
    listDocSubscriptions: async () => subscriptions,
    findAgent: async id => id === 'fleet:person' ? { id, human: true } : { id, runtime_status: { kind: 'ai', status } },
    deliverChat: message => messages.push(message),
  })
  feedback.arm('deck')
  const signal = async () => {
    broadcastSignal('doc-deck', 'signal:build-progress', { value: { phase: 'done' } })
    await new Promise(resolve => setImmediate(resolve))
  }
  await signal()
  assert.deepEqual(messages.map(message => message.to), ['fleet:person'])
  assert.deepEqual(await feedback.subscribers('deck'), ['fleet:sleeper', 'fleet:person'], 'durable subscription survives')
  status = 'awake'
  await signal()
  assert.deepEqual(messages.slice(1).map(message => message.to), ['fleet:sleeper', 'fleet:person'])
  subscriptions.length = 0
  await feedback.releaseIfUnsubscribed('deck')
})
