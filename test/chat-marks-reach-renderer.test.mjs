import assert from 'node:assert/strict'
import test from 'node:test'

import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'

// Highlighter marks on a chat message live in its metadata (`chat_marks`), and
// chat-render draws them from `m.metadata.chat_marks`, where `m` is what
// convertChatEvent returned. The converter is an allowlist with no entry for
// them, so every mark the server held -- planning or yank -- reached no panel.
// Same class as test/build-card-metadata-reaches-renderer.test.mjs: the step
// between the ends is what is tested.
//
// The event is shaped as the store hands it over, metadata as a JSON string.
const marks = [
  { id: 'm1', start: 22, end: 60, quote: '**this part** and the norm $x^2 + y^2$', status: 'yank', by: 'fleet:skip', human: true },
  { id: 'm2', start: 0, end: 4, quote: 'Yank', status: 'live', by: 'fleet:agent' },
]
const storedMarkedMessage = () => ({
  id: 143,
  type: 'chat',
  from_id: 'fleet:skip',
  recipients: ['fleet:agent'],
  text: 'Yank test 65466: keep **this part** and the norm $x^2 + y^2$ as is.',
  timestamp: '2026-10-11T07:59:00.000Z',
  metadata: JSON.stringify({ priority: 'normal', chat_marks: marks, recipient_delivery: [] }),
})

test('a stored message still carries its marks when the renderer reads it', () => {
  const m = convertChatEvent(storedMarkedMessage())
  assert.deepEqual(m.metadata?.chat_marks, marks)
})

// The control: the allowlist stays one. Carrying the marks must not carry the
// rest of the metadata along with them.
test('only the marks cross, not the rest of the metadata', () => {
  const m = convertChatEvent(storedMarkedMessage())
  assert.equal(m.metadata?.recipient_delivery, undefined)
  assert.equal(m.metadata?.priority, undefined)
})

test('a message without marks gets no metadata from them', () => {
  const plain = storedMarkedMessage()
  plain.metadata = JSON.stringify({ priority: 'normal' })
  assert.equal(convertChatEvent(plain).metadata, undefined)
})
