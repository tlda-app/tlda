// A server-fed buffer holds exactly what the server said belongs. An eviction
// in the GLOBAL store must never strip it: the panel's rows are old (long out
// of the 500-event window), the client predicate re-reads a roster that has
// moved on (peer renamed, died, or paged out), and reconcile's remove-failing
// loop would delete rows the intake can never restore — the panel blanks
// while sitting and stays blank. (Skip 10/2: "chat blanks out if i let it sit".)
//
// Drives the real buffer lifecycle through public API only: create the
// server-fed buffer, merge rows as a history page would, flip the client
// verdict as a roster change would, fire the eviction-replace, read back.
import test from 'node:test'
import assert from 'node:assert/strict'

globalThis.window = {
  __TLDA_CONFIG__: {
    name: 'test',
    database: { http: 'http://test.invalid', ws: 'ws://test.invalid' },
    store: { http: 'http://test.invalid', ws: 'ws://test.invalid' },
    licenseKey: '',
  },
  location: { search: '' },
  addEventListener: () => {},
}
globalThis.location = globalThis.window.location
globalThis.localStorage = { getItem: () => null }
const realSetInterval = globalThis.setInterval
globalThis.setInterval = () => ({})
const {
  applyFilterEvents,
  getFilteredFleetEvents,
  replaceFleetEvents,
  requestEarlierBufferedChatHistory,
  setFleetEventBufferPinned,
} = await import('../src/fleet/fleet-data.ts')
globalThis.setInterval = realSetInterval

const rows = [
  { _dbId: 201, type: 'chat', from: 'fleet:cookie-awsh', to: 'fleet:skip', text: 'first' },
  { _dbId: 202, type: 'chat', from: 'fleet:skip', to: 'fleet:cookie-awsh', text: 'second' },
]
const filter = [[['from', 'cookie-awsh']], [['to', 'cookie-awsh']]]

test('eviction-replace keeps server-fed rows the client predicate stops matching', () => {
  const bufferKey = 'chat:test-evict-keeps'
  getFilteredFleetEvents(filter, { matchesFilter: () => true, bufferKey })
  const added = applyFilterEvents(bufferKey, rows)
  assert.equal(added, 2, 'history page merges into the fresh buffer')
  // The roster moves on (rename/die/page-out): same filter text, but the
  // client verdict flips. No wipe — the question did not change.
  const kept = getFilteredFleetEvents(filter, { matchesFilter: () => false, bufferKey })
  assert.equal(kept.length, 2, 'verdict flip alone must not drop rows')
  // A global eviction replaces every view. The held rows are old — outside
  // the global window — so nothing re-seeds them; they must simply survive.
  replaceFleetEvents([])
  const after = getFilteredFleetEvents(filter, { matchesFilter: () => false, bufferKey })
  assert.equal(after.length, 2, 'eviction-replace must not strip server-fed rows')
})

test('eviction-replace does not plant global rows into a server-fed buffer', () => {
  // The reconcile's second loop re-upserts global matches; for a server-fed
  // buffer that would add rows the server never sent for this question.
  const bufferKey = 'chat:test-evict-no-plant'
  getFilteredFleetEvents(filter, { matchesFilter: () => true, bufferKey })
  applyFilterEvents(bufferKey, rows)
  replaceFleetEvents([{ _dbId: 999, type: 'chat', from: 'x', text: 'global stranger' }])
  const after = getFilteredFleetEvents(filter, { matchesFilter: () => true, bufferKey })
  assert.deepEqual(after.map((e) => e._dbId).sort(), [201, 202])
})

test('non-server-fed buffers still reconcile on replace', () => {
  // The guard is server-fed-only: client-matched buffers keep their sync
  // behaviour — non-matching rows drop, global matches seed.
  const bufferKey = 'rail:test-evict-sync'
  getFilteredFleetEvents(filter, { matchesFilter: () => true, bufferKey })
  applyFilterEvents(bufferKey, rows)
  replaceFleetEvents([{ _dbId: 999, type: 'chat', from: 'x', text: 'global stranger' }])
  const after = getFilteredFleetEvents(filter, { matchesFilter: () => true, bufferKey })
  assert.ok(after.some((e) => e._dbId === 999), 'client-matched buffer re-seeds from global')
})

test('a full pinned chat waits for departure, then refills at its oldest retained numeric ID', async t => {
  const { subscribeChat, setChatSubscriptionTransport, dispatchFilterEvents } = await import('../src/fleet/chat-subscription.mjs')
  const bufferKey = 'chat:tied-tail-trim'
  const timestamp = '2026-01-02T12:34:56.000Z'
  const sent = []
  setChatSubscriptionTransport((op, payload) => sent.push(payload))
  const dispose = subscribeChat(filter, 100, () => {}, { correlationKey: bufferKey })
  t.after(() => { dispose(); setChatSubscriptionTransport(null) })
  dispatchFilterEvents({ subId: sent[0].subId, events: [], hasMore: true, requestBeforeId: null })
  getFilteredFleetEvents(filter, { matchesFilter: () => true, bufferKey })
  setFleetEventBufferPinned(bufferKey, false)
  applyFilterEvents(bufferKey, Array.from({ length: 502 }, (_, i) => ({
    _dbId: i + 8, type: 'chat', timestamp, text: String(i),
  })))
  setFleetEventBufferPinned(bufferKey, true)
  assert.equal(requestEarlierBufferedChatHistory(bufferKey, 100), false)
  assert.equal(sent.length, 1)
  setFleetEventBufferPinned(bufferKey, false)
  assert.equal(requestEarlierBufferedChatHistory(bufferKey, 100), true)
  assert.equal(sent[1].before, timestamp)
  assert.equal(sent[1].beforeId, 10)
})
