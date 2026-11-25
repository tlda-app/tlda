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
  chatHistoryCursor,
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

test('returning to the tail cannot turn evicted scrollback into the end of history', () => {
  const h = harness('chat:exhausted-then-trimmed')
  const oldest = '2026-10-31T00:00:00.000Z'
  const trimmed = '2026-11-18T02:21:44.238Z'
  h.page({ requestBefore: oldest, hasMore: false })
  assert.equal(requestEarlierChatHistory('chat:exhausted-then-trimmed', oldest), false)
  // Go to bottom trims the buffer to its newest 500 rows. Those dropped rows
  // still exist on the server; scrolling back up must fetch them again.
  assert.equal(requestEarlierChatHistory('chat:exhausted-then-trimmed', trimmed), true)
  assert.equal(h.lastBefore(), trimmed)
  h.dispose()
})

test('a final page with rows establishes the end at its oldest row, not its request', () => {
  const h = harness('chat:final-page-rows')
  const asked = '2026-11-18T00:00:00.000Z'
  const oldest = '2026-10-31T00:00:00.000Z'
  h.page({ requestBefore: asked, hasMore: false, events: [
    { id: 1, timestamp: oldest },
    { id: 2, timestamp: '2026-11-01T00:00:00.000Z' },
  ] })
  assert.equal(requestEarlierChatHistory('chat:final-page-rows', oldest), false)
  const trimmed = '2026-11-01T00:00:00.000Z'
  assert.equal(requestEarlierChatHistory('chat:final-page-rows', trimmed), true)
  assert.equal(h.lastBefore(), trimmed)
  h.dispose()
})

test('refill replies and failed or newest-page reads preserve the known history end', () => {
  const h = harness('chat:refill-end')
  const oldest = '2026-10-31T00:00:00.000Z'
  const trimmed = '2026-11-18T00:00:00.000Z'
  h.page({ requestBefore: oldest, hasMore: false })
  h.page({ requestBefore: trimmed, hasMore: true, events: [{ id: 1, timestamp: '2026-11-01T00:00:00.000Z' }] })
  h.page({ requestBefore: trimmed, hasMore: false, error: 'query failed' })
  h.page({ requestBefore: null, hasMore: false })
  assert.equal(requestEarlierChatHistory('chat:refill-end', oldest), false)
  assert.equal(requestEarlierChatHistory('chat:refill-end', trimmed), true)
  h.dispose()
})

test('same-timestamp continuation and exhaustion move by numeric event ID', () => {
  const key = 'chat:tied-pages'
  const h = harness(key)
  const timestamp = '2026-05-01T00:00:00.000Z'
  const held = chatHistoryCursor(timestamp, 110)
  h.page({ requestBefore: null, requestBeforeId: null, hasMore: true })
  assert.equal(requestEarlierChatHistory(key, held), true)
  assert.equal(h.sent.at(-1).payload.beforeId, 110)
  h.page({ requestBefore: timestamp, requestBeforeId: 110, hasMore: true,
    nextCursor: timestamp, nextCursorId: 99, truncated: true })
  assert.equal(chatHistoryBoundary(key, held), chatHistoryCursor(timestamp, 99))
  assert.equal(requestEarlierChatHistory(key, held), true)
  assert.equal(h.sent.at(-1).payload.beforeId, 99)
  h.page({ requestBefore: timestamp, requestBeforeId: 99, hasMore: false,
    events: [{ timestamp, id: 8 }, { timestamp, id: 10 }] })
  assert.equal(requestEarlierChatHistory(key, chatHistoryCursor(timestamp, 8)), false)
  assert.equal(requestEarlierChatHistory(key, chatHistoryCursor(timestamp, 10)), true)
  assert.equal(h.sent.at(-1).payload.beforeId, 10)
  h.dispose()
})

test('a timestamp-only server can continue and exhaust a buffer of database rows', () => {
  const key = 'chat:legacy-page'
  const h = harness(key)
  const timestamp = '2026-05-01T00:00:00.000Z'
  const held = chatHistoryCursor(timestamp, 25)
  h.page({ requestBefore: timestamp, hasMore: true, nextCursor: '2026-04-01T00:00:00.000Z' })
  assert.equal(requestEarlierChatHistory(key, held), true)
  assert.equal(h.lastBefore(), '2026-04-01T00:00:00.000Z')
  h.page({ requestBefore: timestamp, hasMore: false })
  assert.equal(requestEarlierChatHistory(key, held), false)
  h.dispose()
})
