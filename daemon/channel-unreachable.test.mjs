// A lone no-channel on a live process is a reconnect window; a repeat is the
// gap. The daemon counts consecutive no-op remedies per agent and emits
// `channel-unreachable` from the second one on, re-emitting at most every
// remind interval while the run continues.
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CHANNEL_UNREACHABLE_REMIND_MS,
  CHANNEL_UNREACHABLE_THRESHOLD,
  clearChannelGap,
  isChannelGapSymptom,
  noteChannelGapNoOp,
} from './channel-unreachable.mjs'

const AGENT = 'fleet:gap-proof'

test('a singleton no-op counts but does not emit', () => {
  const state = new Map()
  const first = noteChannelGapNoOp(state, AGENT, 1000)
  assert.equal(first.count, 1)
  assert.equal(first.sinceMs, 1000)
  assert.equal(first.emit, false)
})

test('the second consecutive no-op emits', () => {
  const state = new Map()
  noteChannelGapNoOp(state, AGENT, 1000)
  const second = noteChannelGapNoOp(state, AGENT, 2000)
  assert.equal(second.count, 2)
  assert.equal(second.sinceMs, 1000)
  assert.equal(second.emit, true)
})

test('further no-ops inside the remind window stay quiet but keep counting', () => {
  const state = new Map()
  noteChannelGapNoOp(state, AGENT, 1000)
  noteChannelGapNoOp(state, AGENT, 2000)
  const third = noteChannelGapNoOp(state, AGENT, 2000 + CHANNEL_UNREACHABLE_REMIND_MS - 1)
  assert.equal(third.count, 3)
  assert.equal(third.emit, false)
})

test('the run re-emits once the remind interval elapses', () => {
  const state = new Map()
  noteChannelGapNoOp(state, AGENT, 1000)
  noteChannelGapNoOp(state, AGENT, 2000)
  const later = noteChannelGapNoOp(state, AGENT, 2000 + CHANNEL_UNREACHABLE_REMIND_MS)
  assert.equal(later.count, 3)
  assert.equal(later.sinceMs, 1000)
  assert.equal(later.emit, true)
})

test('clearing ends the run: the next no-op is a singleton again', () => {
  const state = new Map()
  noteChannelGapNoOp(state, AGENT, 1000)
  noteChannelGapNoOp(state, AGENT, 2000)
  clearChannelGap(state, AGENT)
  const next = noteChannelGapNoOp(state, AGENT, 3000)
  assert.equal(next.count, 1)
  assert.equal(next.sinceMs, 3000)
  assert.equal(next.emit, false)
})

test('counts are per agent', () => {
  const state = new Map()
  noteChannelGapNoOp(state, AGENT, 1000)
  const other = noteChannelGapNoOp(state, 'fleet:other', 1000)
  assert.equal(other.count, 1)
  assert.equal(other.emit, false)
  assert.equal(noteChannelGapNoOp(state, AGENT, 2000).emit, true)
})

test('only the no-usable-channel symptoms count as the gap', () => {
  assert.equal(CHANNEL_UNREACHABLE_THRESHOLD, 2)
  assert.equal(isChannelGapSymptom('no-channel'), true)
  assert.equal(isChannelGapSymptom('channel-closed'), true)
  assert.equal(isChannelGapSymptom('channel-silent'), false)
  assert.equal(isChannelGapSymptom('channel-refused'), false)
  assert.equal(isChannelGapSymptom('constructor'), false)
  assert.equal(isChannelGapSymptom(null), false)
})
