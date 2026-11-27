import assert from 'node:assert/strict'
import test from 'node:test'
import { createVoiceTransitionRing } from './voiceTransitions.mjs'

test('the ring keeps the most recent transitions and counts every one', () => {
  let t = 1000
  const ring = createVoiceTransitionRing({ capacity: 3, now: () => t })
  for (const [type, reason] of [['recording', 'on'], ['track', 'mute'], ['track', 'unmute'], ['track', 'mute'], ['recording', 'off']]) {
    ring.record(type, reason)
    t += 100
  }
  const snapshot = ring.snapshot(t)
  assert.equal(snapshot.total, 5)
  assert.deepEqual(snapshot.counts, { 'recording:on': 1, 'track:mute': 2, 'track:unmute': 1, 'recording:off': 1 })
  assert.deepEqual(snapshot.recent, [
    { agoMs: 300, type: 'track', reason: 'unmute' },
    { agoMs: 200, type: 'track', reason: 'mute' },
    { agoMs: 100, type: 'recording', reason: 'off' },
  ])
})

test('only the fixed vocabulary is recorded: labels and free text become other, unknown types nothing', () => {
  const ring = createVoiceTransitionRing({ now: () => 0 })
  ring.record('device', 'MacBook Pro Microphone (Built-in)')
  ring.record('bridge', 'server said: upstream 1011 internal error')
  ring.record('transcript', 'hello world')
  const snapshot = ring.snapshot(0)
  assert.deepEqual(snapshot.counts, { 'device:other': 1, 'bridge:other': 1 })
  assert.equal(snapshot.total, 2)
  assert.ok(!JSON.stringify(snapshot).includes('MacBook') && !JSON.stringify(snapshot).includes('1011') && !JSON.stringify(snapshot).includes('hello'))
})
