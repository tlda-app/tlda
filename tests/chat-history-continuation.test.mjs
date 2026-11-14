// A history page that holds nothing for a chat must still let it page further.
//
// The server reports where its bounded walk got to (`nextCursor`) when it could
// not fill a page. A DM buried under a busy viewer's other traffic comes back
// empty with that cursor, and the panel's buffer — the only source of its
// boundary — has not moved, or does not exist. These tests drive the client
// half of the paging contract over its real transport seam.
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  chatHistoryBoundary,
  dispatchFilterEvents,
  requestEarlierChatHistory,
  setChatSubscriptionTransport,
  subscribeChat,
} from '../src/fleet/chat-subscription.mjs'

function harness(key) {
  const sent = []
  setChatSubscriptionTransport(async (operation, payload) => { sent.push({ operation, payload }) })
  const dispose = subscribeChat([[['dm', 'fleet:quiet']]], 100, () => {}, { humanId: 'fleet:viewer', correlationKey: key })
  const subId = sent[0].payload.subId
  const page = data => dispatchFilterEvents({ subId, reason: 'history', events: [], ...data })
  const lastBefore = () => sent.filter(s => s.operation === 'subscribe-filter').at(-1).payload.before
  return { sent, page, lastBefore, dispose }
}

test('an empty first page with a cursor gives an empty buffer something to page from', () => {
  const h = harness('chat:empty-first')
  assert.equal(requestEarlierChatHistory('chat:empty-first', null), false, 'nothing to ask from before any page')
  h.page({ requestBefore: null, hasMore: true, nextCursor: '2026-03-01T00:00:00.000Z', truncated: true })
  assert.equal(chatHistoryBoundary('chat:empty-first', null), '2026-03-01T00:00:00.000Z')
  assert.equal(requestEarlierChatHistory('chat:empty-first', null), true)
  assert.equal(h.lastBefore(), '2026-03-01T00:00:00.000Z')
  // The chain continues while the buffer has not moved.
  h.page({ requestBefore: '2026-03-01T00:00:00.000Z', hasMore: true, nextCursor: '2026-02-01T00:00:00.000Z', truncated: true })
  assert.equal(requestEarlierChatHistory('chat:empty-first', null), true)
  assert.equal(h.lastBefore(), '2026-02-01T00:00:00.000Z')
  // And ends honestly.
  h.page({ requestBefore: '2026-02-01T00:00:00.000Z', hasMore: false, nextCursor: null })
  assert.equal(requestEarlierChatHistory('chat:empty-first', null), false)
  h.dispose()
})

test('an older page that held nothing continues from the cursor, not the unmoved boundary', () => {
  const h = harness('chat:unmoved')
  const held = '2026-05-01T00:00:00.000Z'
  assert.equal(requestEarlierChatHistory('chat:unmoved', held), true)
  assert.equal(h.lastBefore(), held)
  h.page({ requestBefore: held, hasMore: true, nextCursor: '2026-04-01T00:00:00.000Z', truncated: true })
  assert.equal(chatHistoryBoundary('chat:unmoved', held), '2026-04-01T00:00:00.000Z')
  assert.equal(requestEarlierChatHistory('chat:unmoved', held), true)
  assert.equal(h.lastBefore(), '2026-04-01T00:00:00.000Z')
  h.dispose()
})

test('once the buffer moves, the buffer is the boundary again', () => {
  const h = harness('chat:moved')
  const held = '2026-05-01T00:00:00.000Z'
  requestEarlierChatHistory('chat:moved', held)
  h.page({ requestBefore: held, hasMore: true, nextCursor: '2026-04-01T00:00:00.000Z' })
  // The page landed rows: the oldest held is now newer than the cursor.
  const landed = '2026-04-15T00:00:00.000Z'
  assert.equal(chatHistoryBoundary('chat:moved', landed), landed)
  // A live-tail trim moved it NEWER than where the chain began: the hole the
  // trim made must be asked for, so the cursor is not used.
  const trimmed = '2026-06-01T00:00:00.000Z'
  assert.equal(chatHistoryBoundary('chat:moved', trimmed), trimmed)
  requestEarlierChatHistory('chat:moved', trimmed)
  assert.equal(h.lastBefore(), trimmed)
  h.dispose()
})
