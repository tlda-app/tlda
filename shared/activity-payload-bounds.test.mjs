import assert from 'node:assert/strict'
import test from 'node:test'

import { boundActivityMetadata, boundActivityPayload } from './activity-payload-bounds.mjs'
import { activityEventMessage } from '../agent-runtime/activity-send.mjs'

// An activity card is bounded on the daemon before sending and again on the
// server before storing, so bounding twice must equal bounding once: re-cut,
// a marker counted the old marker's characters ("[truncated 25 chars]" for a
// 500,000-character Write).
test('bounding an already-bounded value leaves it unchanged, markers and all', () => {
  const values = [
    'x'.repeat(500_000),
    Array.from({ length: 130 }, (_, i) => i),
    Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`k${i}`, 'v'.repeat(20_000)])),
    { content: 'y'.repeat(40_000), nested: { deeper: [{ text: 'z'.repeat(30_000) }] } },
  ]
  for (const value of values) {
    const once = boundActivityPayload(value)
    assert.deepEqual(boundActivityPayload(once), once)
  }
  const result = { edits: Array.from({ length: 30 }, (_, i) => ({ i })) }
  const onceResult = boundActivityPayload(result, { arrayLimit: 20 })
  assert.deepEqual(boundActivityPayload(onceResult, { arrayLimit: 20 }), onceResult)
  assert.equal(onceResult.edits.at(-1), '[truncated 10 array items]')
})

test('a large Write is stored with the count of what the daemon cut', () => {
  const content = 'x'.repeat(500_000)
  const message = activityEventMessage('fleet:a', { tool: 'Write', arg: 'big.qmd', input: { file_path: 'big.qmd', content }, ts: 1 })
  const stored = boundActivityMetadata(message)
  assert.equal(stored.input.content, `${'x'.repeat(16_000)}\n[truncated ${content.length - 16_000} chars]`)
  assert.deepEqual(stored.input, message.input)
  assert.equal(stored.arg, message.arg)
})

test('a value made to look bounded is still bounded', () => {
  // A marker with an unbounded count would carry a string of any size past the
  // bound, and a non-string last item would carry a nested array past the depth
  // and string bounds.
  const forged = `${'x'.repeat(16_000)}\n[truncated ${'9'.repeat(100_000)} chars]`
  assert.ok(boundActivityPayload(forged).length < 16_100)
  let nested = 'y'.repeat(100_000)
  for (let i = 0; i < 50; i++) nested = [...Array.from({ length: 80 }, () => 0), [`[truncated 1 array items]`], nested].slice(0, 81)
  const deep = [...Array.from({ length: 80 }, () => 0), [`[truncated 1 array items]`, nested]]
  const bounded = boundActivityPayload(deep)
  assert.ok(JSON.stringify(bounded).length < 20_000, `bounded to ${JSON.stringify(bounded).length} characters`)
})
