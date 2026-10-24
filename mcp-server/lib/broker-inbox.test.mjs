import test from 'node:test'
import assert from 'node:assert/strict'

import { brokerSocketUrl, isInboxPayloadFor } from './broker-inbox.mjs'

test('the broker socket is /nats on the fleet origin, carrying the token the way a browser WebSocket must', () => {
  assert.equal(brokerSocketUrl('wss://tlda.example.org', 'abc'), 'wss://tlda.example.org/nats?token=abc')
  assert.equal(brokerSocketUrl('ws://127.0.0.1:5176', null), 'ws://127.0.0.1:5176/nats')
})

test('only a well-formed payload addressed to this agent is surfaced; anything else is terminated', () => {
  const ok = { v: 1, event_id: 7, recipient: 'fleet:a', text: 'hi' }
  assert.equal(isInboxPayloadFor(ok, 'fleet:a'), true)
  assert.equal(isInboxPayloadFor(ok, 'fleet:b'), false)
  assert.equal(isInboxPayloadFor({ ...ok, event_id: '7' }, 'fleet:a'), false)
  assert.equal(isInboxPayloadFor(null, 'fleet:a'), false)
  assert.equal(isInboxPayloadFor('text', 'fleet:a'), false)
})
