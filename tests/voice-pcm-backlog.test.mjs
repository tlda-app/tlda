import assert from 'node:assert/strict'
import test from 'node:test'
import { PcmBacklog } from '../src/voice-indicator.mjs'

function frame(sequence) {
  // The worklet emits 42 or 43 Int16 samples per 48 kHz render quantum.
  const buffer = new ArrayBuffer(86)
  new DataView(buffer).setUint32(0, sequence)
  return buffer
}

test('a large blocked queue retains every frame and drains in order after reconnect', () => {
  const backlog = new PcmBacklog()
  const count = 150_000
  for (let i = 0; i < count; i++) backlog.push(88, frame(i))
  assert.ok(backlog.bytes < backlog.maxBytes)

  assert.equal(backlog.drain(88, () => false), false)
  assert.equal(backlog.length, count)
  assert.equal(backlog.bytes, count * 86)

  let delivered = 0
  const send = buffer => {
    assert.equal(new DataView(buffer).getUint32(0), delivered++)
    return true
  }
  assert.equal(backlog.drain(88, buffer => delivered < 200 && send(buffer)), false)
  assert.equal(backlog.length, count - 200)
  assert.equal(backlog.bytes, (count - 200) * 86)
  assert.equal(backlog.drain(88, send), true)
  assert.equal(delivered, count)
  assert.equal(backlog.length, 0)
  assert.equal(backlog.bytes, 0)
  assert.equal(backlog.snapshot().flushedFrames, count)
  assert.equal(backlog.snapshot().droppedFrames, 0)
})

test('blocked drain discards stale epochs and retains newly queued frames after older audio', () => {
  const backlog = new PcmBacklog()
  backlog.push(1, frame(0))
  backlog.push(2, frame(1))
  backlog.push(1, frame(2))
  backlog.push(2, frame(3))
  let calls = 0
  assert.equal(backlog.drain(2, () => {
    calls++
    backlog.push(2, frame(4))
    return false
  }), false)
  assert.equal(calls, 1)
  assert.equal(backlog.snapshot().droppedFrames, 2)
  assert.equal(backlog.bytes, 3 * 86)
  const sent = []
  assert.equal(backlog.drain(2, buffer => { sent.push(new DataView(buffer).getUint32(0)); return true }), true)
  assert.deepEqual(sent, [1, 3, 4])
  assert.equal(backlog.bytes, 0)
})
