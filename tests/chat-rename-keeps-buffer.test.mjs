// A rename-only filter rewrite must not wipe the panel's buffer.
//
// The rewrite preserves the conversation (same agents, new labels), but the
// server-fed buffer used to treat every filter text change as a new question:
// it emptied the store and refilled it a network round-trip later, collapsing
// the list and its scroll position for zero semantic change — on top of the
// filter-change tail jump. The rewrite's author records each rename so the
// wipe stands down; the server resubscription still updates to the new text,
// which is what keeps future traffic matching (the May feature itself).
//
// Drives the real buffer lifecycle through public API only: create the
// server-fed buffer, merge rows as a history page would, change the filter,
// read back.
import test from 'node:test'
import assert from 'node:assert/strict'

// fleet-data reads the injected app config at import; stub the sliver it
// needs (same shape as tests/chat-optimistic-rekey.test.mjs) and import
// dynamically once the globals exist.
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
// The store graph starts polling intervals at import that would keep the
// test process alive after the verdicts; neuter them (same as
// tests/chat-optimistic-rekey.test.mjs). The test drives stores
// synchronously and depends on no timer.
const realSetInterval = globalThis.setInterval
globalThis.setInterval = () => ({})
const {
  applyFilterEvents,
  getFilteredFleetEvents,
  noteRenameFilterRewrite,
} = await import('../src/fleet/fleet-data.ts')
globalThis.setInterval = realSetInterval

const matchesAnything = () => true
const rows = [
  { _dbId: 101, type: 'chat', from: 'agent-a', text: 'first' },
  { _dbId: 102, type: 'chat', from: 'agent-a', text: 'second' },
]
const filterA = [[['from', 'old-name']]]
const filterB = [[['from', 'new-name']]]
const filterC = [[['from', 'someone-else']]]
const keyOf = (filter) => JSON.stringify(filter)

function seedBuffer(bufferKey, filter) {
  getFilteredFleetEvents(filter, { matchesFilter: matchesAnything, bufferKey })
  const added = applyFilterEvents(bufferKey, rows)
  assert.equal(added, 2, 'history page merges into the fresh buffer')
}

test('a recorded rename-only rewrite keeps the buffer rows', () => {
  const bufferKey = 'chat:test-rename-keeps'
  seedBuffer(bufferKey, filterA)
  noteRenameFilterRewrite(bufferKey, keyOf(filterA), keyOf(filterB))
  const after = getFilteredFleetEvents(filterB, { matchesFilter: matchesAnything, bufferKey })
  assert.equal(after.length, 2, 'rename-only must not wipe: past events stay put')
})

test('an unrecorded filter change still wipes (genuine new question)', () => {
  const bufferKey = 'chat:test-rename-wipes'
  seedBuffer(bufferKey, filterA)
  const after = getFilteredFleetEvents(filterC, { matchesFilter: matchesAnything, bufferKey })
  assert.equal(after.length, 0, 'genuine filter changes must still clear stale rows')
})

test('a stale record never suppresses a later genuine wipe', () => {
  const bufferKey = 'chat:test-rename-stale'
  seedBuffer(bufferKey, filterA)
  // Recorded A→B, but an unrelated change to C lands first: the record is
  // consumed on check and the genuine change wipes.
  noteRenameFilterRewrite(bufferKey, keyOf(filterA), keyOf(filterB))
  const afterGenuine = getFilteredFleetEvents(filterC, { matchesFilter: matchesAnything, bufferKey })
  assert.equal(afterGenuine.length, 0, 'unmatched record must not suppress the wipe')
  // Re-seed under C, then revert to B with no live record: still wipes.
  applyFilterEvents(bufferKey, rows)
  const afterRevert = getFilteredFleetEvents(filterB, { matchesFilter: matchesAnything, bufferKey })
  assert.equal(afterRevert.length, 0, 'consumed record must not suppress a later wipe')
})
