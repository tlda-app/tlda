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
