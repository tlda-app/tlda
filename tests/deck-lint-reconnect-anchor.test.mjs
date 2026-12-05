// Deck lint flags hold their rows in component state, not in an event buffer,
// so the reconnect catch-up could not find their newest row and every restart
// re-read each of their 200-row windows. A subscription can now say how to
// read its own newest held row.
import assert from 'node:assert/strict'
import test from 'node:test'

import { dispatchFilterEvents, resubscribeAll, setChatSubscriptionTransport, subscribeChat } from '../src/fleet/chat-subscription.mjs'
import { newestHeldRowTimestamp } from '../src/deck-lint-flags.mjs'

test('a subscription holding rows outside the event buffers is anchored by its own reader on reconnect', async () => {
  const sent = []
  setChatSubscriptionTransport(async (operation, payload) => { sent.push({ operation, payload }); return { ok: true } })
  const rows = [{ id: 41, timestamp: '2026-12-05T07:58:00.000Z' }, { id: 42, timestamp: '2026-12-05T08:00:00.000Z' }]
  const dispose = subscribeChat([[['from', 'fleet:skip'], ['to', 'fleet:a']]], 200, () => {}, {
    humanId: 'fleet:skip', correlationKey: 'deck-lint:deck:nav:exceptions',
    newestHeld: () => newestHeldRowTimestamp(rows),
  })
  const subId = sent[0].payload.subId
  dispatchFilterEvents({ subId, reason: 'history', events: rows, bootId: 1796457000000, hasMore: true })
  // The event-buffer reader knows nothing of these rows, as in the app.
  await resubscribeAll({ newestHeld: () => null })
  const resent = sent.filter(s => s.operation === 'subscribe-filter').at(-1).payload
  assert.equal(resent.subId, subId)
  assert.equal(resent.after, '2026-12-05T08:00:00.000Z')
  assert.equal(resent.afterBootId, 1796457000000)
  assert.equal(resent.window, 200)
  dispose()
})

test('the newest held row is the newest the server stored', () => {
  assert.equal(newestHeldRowTimestamp([]), null)
  assert.equal(newestHeldRowTimestamp([
    { id: 7, timestamp: '2026-12-05T08:00:00.000Z' },
    { event_id: 9, timestamp: '2026-12-05T08:01:00.000Z' },
    // Not stored by the server, or not comparable: never an anchor.
    { timestamp: '2026-12-05T09:00:00.000Z' },
    { id: 'tmp-1', timestamp: '2026-12-05T09:00:00.000Z' },
    { id: 10, timestamp: 1796460000000 },
  ]), '2026-12-05T08:01:00.000Z')
})
