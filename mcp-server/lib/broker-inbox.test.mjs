import test from 'node:test'
import assert from 'node:assert/strict'

import { brokerSocketUrl, isNotificationFor } from './broker-inbox.mjs'

test('the broker socket is /nats on the fleet origin, carrying the token the way a browser WebSocket must', () => {
  assert.equal(brokerSocketUrl('wss://tlda.example.org', 'abc'), 'wss://tlda.example.org/nats?token=abc')
  assert.equal(brokerSocketUrl('ws://127.0.0.1:5176', null), 'ws://127.0.0.1:5176/nats')
})

test('only a readable notification addressed to this agent is shown; anything else is terminated', () => {
  const ok = { v: 2, recipient: 'fleet:a', text: '📬 Check your inbox(). You have a message from b: hi', priority: 'normal', unread: 1 }
  assert.equal(isNotificationFor(ok, 'fleet:a'), true)
  assert.equal(isNotificationFor(ok, 'fleet:b'), false)
  assert.equal(isNotificationFor({ ...ok, text: '' }, 'fleet:a'), false)
  assert.equal(isNotificationFor({ ...ok, text: 7 }, 'fleet:a'), false)
  assert.equal(isNotificationFor(null, 'fleet:a'), false)
  assert.equal(isNotificationFor('text', 'fleet:a'), false)
})
