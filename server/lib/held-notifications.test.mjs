import assert from 'node:assert/strict'
import test from 'node:test'

import { createHeldNotifications, heldNotificationTerms } from './held-notifications.mjs'

const HOUR = 60 * 60 * 1000

// `wake` stands in for requestWake: while the broker refuses, it holds the
// notification again through the same `hold`, as requestWake does.
function rig({ refusals }) {
  let clock = Date.parse('2026-10-25T00:00:00.000Z')
  const log = []
  let store
  store = createHeldNotifications({
    keyFor: (agentId, source) => `${source.sourceEventId}:${agentId}`,
    connected: () => true,
    now: () => clock,
    wake: async (item, { heldSince }) => {
      if (refusals.count-- > 0) return { ok: false, status: 'notification-held', ...store.hold({ ...item, reason: 'broker refused again', heldSince }) }
      return { ok: true, status: 'notification-published' }
    },
    onGivenUp: async (item, ageMs) => { log.push(['given-up', item.heldAt, ageMs]) },
    onReleased: async item => { log.push(['released', item.heldAt]) },
  })
  return { store, log, advance: ms => { clock += ms } }
}
const notice = { agentId: 'fleet:a', text: 'mail', source: { sourceEventId: 7 }, reason: 'broker down' }

test('a release the broker refuses keeps the first hold time', async () => {
  const { store, log, advance } = rig({ refusals: { count: 2 } })
  const { heldAt } = store.hold(notice)
  for (let i = 0; i < 2; i++) {
    advance(HOUR)
    await store.release('retry')
    assert.deepEqual(store.entries().map(e => e.heldAt), [heldAt], `still held since the first time after failed release ${i + 1}`)
  }
  advance(HOUR)
  await store.release('reconnect')
  assert.deepEqual(log, [['released', heldAt]], 'released with its original held_since')
  assert.equal(store.size(), 0)
})

test('the age limit counts from the first hold, through failed retries', async () => {
  const { store, log, advance } = rig({ refusals: { count: 100 } })
  const { heldAt } = store.hold(notice)
  for (let i = 0; i < 6; i++) {
    advance(HOUR)
    await store.release('retry')
  }
  advance(HOUR)
  await store.release('retry')
  assert.equal(log.length, 1)
  assert.equal(log[0][0], 'given-up')
  assert.equal(log[0][1], heldAt)
  assert.equal(log[0][2], 7 * HOUR)
  assert.equal(store.size(), 0)
})

test('a full store refuses a new notification, naming how many it holds', () => {
  const store = createHeldNotifications({ keyFor: (a, s) => `${s.sourceEventId}:${a}`, connected: () => true, wake: async () => ({ ok: true }), maxEntries: 1 })
  assert.equal(store.hold(notice).held, true)
  assert.deepEqual(store.hold({ ...notice, source: { sourceEventId: 8 } }), { held: false, refused: '1 notifications already held, the most this server keeps' })
  assert.equal(store.hold(notice).held, true, 'the same notification again is not a new one')
})

test('the sender is told when a held notification is given up, and not when it is released', async () => {
  let clock = Date.parse('2026-11-10T08:11:39.467Z')
  let brokerTakes = false
  const told = []
  const store = createHeldNotifications({
    keyFor: (agentId, source) => `${source.sourceEventId}:${agentId}`,
    connected: () => true,
    now: () => clock,
    wake: async (item, { heldSince }) => brokerTakes ? { ok: true, status: 'notification-published' } : { ok: false, status: 'notification-held', ...store.hold({ ...item, heldSince }) },
    tellSender: async notice => { told.push(notice) },
  })
  store.hold({ agentId: 'fleet:deck', asker: 'fleet:writer', text: 'mail', source: { sourceEventId: 10293276 }, reason: 'broker timed out' })
  brokerTakes = true
  clock += 6_000
  await store.release('reconnect')
  assert.deepEqual(told, [], 'a release is the promised outcome; the sender gets no receipt')

  brokerTakes = false
  store.hold({ agentId: 'fleet:deck', asker: 'fleet:writer', text: 'mail', source: { sourceEventId: 10293277 }, reason: 'broker timed out' })
  clock += 6 * HOUR + 60_000
  await store.release('retry')
  assert.equal(told.length, 1)
  assert.equal(told[0].to, 'fleet:writer')
  assert.match(told[0].text, /^Your message 10293277 to fleet:deck was not delivered: the broker did not take its notification from 2026-11-10T08:11:45\.467Z for 361 minutes \(broker timed out\)/)
  assert.equal(store.size(), 0)
})

test('the chat result states the retry terms it is held under', () => {
  assert.equal(heldNotificationTerms('2026-11-10T08:11:39.467Z', 'publish timed out'),
    'notification held since 2026-11-10T08:11:39.467Z: the broker did not take it (publish timed out). It is sent again when the broker reconnects and every 15 s for up to 6 hours; you are told only if it is given up')
})
