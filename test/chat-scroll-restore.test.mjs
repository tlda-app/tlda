import assert from 'node:assert/strict'
import test from 'node:test'

import {
  chatScrollStoreKey,
  decideScrollRestore,
  readChatScrollState,
  writeChatScrollState,
} from '../src/shapes/chatViewportAnchor.mjs'

// Scroll restoration across reload: the panel persists its position (tail, or
// the anchor key + within-item offset) and restores to it on the next mount,
// so a reader scrolled up to a card is still looking at it after a reload
// instead of landing at the tail. The record is the position itself —
// restoring adopts it by key membership, with no pixel walk.

const FILTER = '[[["from","x"]]]'

test('store key is namespaced per panel', () => {
  assert.equal(chatScrollStoreKey('shape:abc'), 'tlda:chat-scroll:v1:shape:abc')
})

function fakeStorage() {
  const m = new Map()
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)) },
    _raw: (k, v) => { m.set(k, v) },
  }
}

test('storage round-trips the saved state', () => {
  const storage = fakeStorage()
  const key = chatScrollStoreKey('shape:abc')
  const state = { v: 1, filterKey: FILTER, tail: false, anchorKey: 'b', anchorOffset: 50 }
  assert.equal(writeChatScrollState(storage, key, state), true)
  assert.deepEqual(readChatScrollState(storage, key), state)
})

test('storage read tolerates missing and corrupt records', () => {
  const storage = fakeStorage()
  assert.equal(readChatScrollState(storage, chatScrollStoreKey('shape:abc')), null)
  storage._raw(chatScrollStoreKey('shape:abc'), '{nope')
  assert.equal(readChatScrollState(storage, chatScrollStoreKey('shape:abc')), null)
  storage._raw(chatScrollStoreKey('shape:abc'), '"just-a-string"')
  assert.equal(readChatScrollState(storage, chatScrollStoreKey('shape:abc')), null)
})

// A pending restore retries across mount settling: the first population may
// precede the synced filter or the anchored row, so a single refusal must
// hold rather than fall to the tail.

function decide(saved, resetKey, atTail, keys) {
  const set = new Set(keys)
  return decideScrollRestore({ saved, resetKey, atTail, hasKey: (k) => set.has(k) })
}

const ANCHORED = { v: 1, filterKey: FILTER, tail: false, anchorKey: 'b', anchorOffset: 50 }

test('pending restore jumps when the filter matches and the key is present', () => {
  assert.deepEqual(
    decide(ANCHORED, FILTER, true, ['a', 'b']),
    { action: 'restore', anchorKey: 'b', anchorOffset: 50 },
  )
})

test('pending restore holds while the filter is still settling', () => {
  assert.deepEqual(decide(ANCHORED, '[]', true, ['b']), { action: 'hold' })
  assert.deepEqual(decide(ANCHORED, '', true, ['b']), { action: 'hold' })
  assert.deepEqual(decide(ANCHORED, null, true, ['b']), { action: 'hold' })
})

test('pending restore holds while the anchored row has not arrived', () => {
  assert.deepEqual(decide(ANCHORED, FILTER, true, ['a']), { action: 'hold' })
  assert.deepEqual(decide(ANCHORED, FILTER, true, []), { action: 'hold' })
})

test('pending restore abandons on a genuine filter change', () => {
  assert.deepEqual(
    decide(ANCHORED, '[[["from","someone-else"]]]', true, ['b']),
    { action: 'abandon' },
  )
})

test('pending restore abandons once the reader moves off the tail', () => {
  assert.deepEqual(
    decide(ANCHORED, FILTER, false, ['a', 'b']),
    { action: 'abandon' },
  )
})

test('pending restore abandons records that can never resolve', () => {
  const keys = ['a', 'b']
  assert.deepEqual(decide(null, FILTER, true, keys), { action: 'abandon' })
  assert.deepEqual(decide('x', FILTER, true, keys), { action: 'abandon' })
  assert.deepEqual(decide({ ...ANCHORED, v: 2 }, FILTER, true, keys), { action: 'abandon' })
  assert.deepEqual(decide({ ...ANCHORED, tail: true }, FILTER, true, keys), { action: 'abandon' })
  assert.deepEqual(decide({ ...ANCHORED, filterKey: '' }, FILTER, true, keys), { action: 'abandon' })
  assert.deepEqual(decide({ ...ANCHORED, anchorKey: '' }, FILTER, true, keys), { action: 'abandon' })
  assert.deepEqual(decide({ ...ANCHORED, anchorOffset: -1 }, FILTER, true, keys), { action: 'abandon' })
  assert.deepEqual(decide({ ...ANCHORED, anchorOffset: '50' }, FILTER, true, keys), { action: 'abandon' })
})
