// A reconnect after a server restart asks only for what the panel missed.
//
// Every open panel used to re-read its whole window on reconnect, and on a
// restart those reads arrived together and filled the search pool. The client
// half: a reconnect names the newest row each buffer holds and the boot it last
// heard from, and only the server decides whether that boot has ended.
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  chatHistoryBoundary,
  dispatchFilterEvents,
  resubscribeAll,
  setChatSubscriptionTransport,
  subscribeChat,
  subscribeChatArrivals,
} from '../src/fleet/chat-subscription.mjs'

function transport() {
  const sent = []
  setChatSubscriptionTransport(async (operation, payload) => { sent.push({ operation, payload }); return { ok: true } })
  return sent
}

test('a reconnect sends the held row and last boot only once a boot is known, and only for a buffer holding rows', async () => {
  const sent = transport()
  const held = { 'chat:busy': '2026-12-05T06:20:00.000Z', 'chat:empty': null }
  const disposeBusy = subscribeChat([[['to', 'fleet:a']]], 100, () => {}, { humanId: 'fleet:viewer', correlationKey: 'chat:busy' })
  const disposeEmpty = subscribeChat([[['to', 'fleet:b']]], 60, () => {}, { humanId: 'fleet:viewer', correlationKey: 'chat:empty' })
  const disposeBare = subscribeChat([[['to', 'fleet:c']]], 1, () => {}, { humanId: 'fleet:viewer' })
  const newestHeld = key => held[key] ?? null
  const reconnectSends = () => sent.filter(s => s.operation === 'subscribe-filter').slice(-3).map(s => s.payload)

  // No history page answered yet: no boot to compare, so every window is full.
  await resubscribeAll({ newestHeld })
  for (const payload of reconnectSends()) {
    assert.equal(payload.after, undefined)
    assert.equal(payload.afterBootId, undefined)
  }

  const busySubId = sent[0].payload.subId
  dispatchFilterEvents({ subId: busySubId, reason: 'history', events: [], bootId: 1796452000000, hasMore: true })
  await resubscribeAll({ newestHeld })
  const [busy, empty, bare] = reconnectSends()
  assert.equal(busy.after, '2026-12-05T06:20:00.000Z')
  assert.equal(busy.afterBootId, 1796452000000)
  assert.equal(busy.window, 100, 'the window still bounds the reply')
  assert.equal(empty.after, undefined, 'an empty buffer asks for its full window')
  assert.equal(bare.after, undefined, 'a subscription without a buffer asks for its full window')
  disposeBusy(); disposeEmpty(); disposeBare()
})

test('a catch-up reply resets the paging continuation as the full newest page did', () => {
  const sent = transport()
  const dispose = subscribeChat([[['dm', 'fleet:quiet']]], 100, () => {}, { humanId: 'fleet:viewer', correlationKey: 'chat:catch-up' })
  const subId = sent[0].payload.subId
  const held = '2026-05-01T00:00:00.000Z'
  // An older page that held nothing leaves a cursor below the held boundary.
  dispatchFilterEvents({ subId, reason: 'history', events: [], requestBefore: held, requestBeforeId: null, hasMore: true, nextCursor: '2026-04-01T00:00:00.000Z' })
  assert.equal(chatHistoryBoundary('chat:catch-up', held), '2026-04-01T00:00:00.000Z')
  // A catch-up with nothing new delivers no rows; the full page it replaces
  // always delivered rows, and that cleared the cursor.
  dispatchFilterEvents({ subId, reason: 'history', events: [], requestBefore: null, requestBeforeId: null, hasMore: false, nextCursor: null, catchUp: true, bootId: 2 })
  assert.equal(chatHistoryBoundary('chat:catch-up', held), held)
  dispose()
})

test('an arrivals-only subscription asks for no history, on subscribe or on reconnect', async () => {
  const sent = transport()
  const dispose = subscribeChatArrivals([[['to', 'fleet:radio']]], () => {}, { humanId: 'fleet:viewer', correlationKey: 'radio:test' })
  assert.equal(sent[0].payload.window, 0)
  await resubscribeAll({ newestHeld: () => '2026-12-05T06:20:00.000Z' })
  const resent = sent.filter(s => s.operation === 'subscribe-filter').at(-1).payload
  assert.equal(resent.subId, sent[0].payload.subId)
  assert.equal(resent.window, 0)
  dispose()
})
