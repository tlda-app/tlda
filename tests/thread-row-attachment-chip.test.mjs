import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { renderThreadRows } from '../src/fleet/activity-render.mjs'
import { attachmentTokenHtml } from '../src/fleet/chat-render.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'

// The recorded read: hover-repair-opus's thread({message_id: 10685669}) row
// (activity#10686041) opens a thread card whose one row is chat#10685669, which
// carries {{att:0}}. FleetChatShape's threadRowsFromEvents turns the fetched
// event into { timestamp, from, to, body, message: convertChatEvent(event) }.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/thread-attachment-token-event.json', import.meta.url), 'utf8'))
const event = fixture.readMessage
const ctx = { renderMarkdown: s => s, getNickClass: () => 'chat-nick' }

test('a thread card row draws its attachment as the chat chip, not the raw token', () => {
  assert.deepEqual(fixture.threadCall.input, { message_id: event.id })
  const message = convertChatEvent({ ...event })
  const row = { timestamp: event.timestamp, from: event.fromName, to: event.toName, body: event.text, message }
  const html = renderThreadRows([row], ctx)
  assert.ok(!html.includes('{{att:0}}'), 'raw {{att:0}} placeholder must not reach the card')
  const doc = new JSDOM(html).window.document
  const chip = doc.querySelector('.pretty-msg-body .ref-chip[data-path][data-url]')
  assert.ok(chip, 'thread row must carry chat’s actionable attachment chip')
  const expected = new JSDOM(attachmentTokenHtml(message, message._inlineAttachments, '0').html).window.document.querySelector('.ref-chip')
  assert.equal(chip.outerHTML, expected.outerHTML)
  assert.equal(chip.dataset.url, '/api/file?path=PLACEHOLDER_UPLOAD/go-timing-check.md')
  assert.equal(chip.textContent, '📄go-timing-check.md')
  assert.ok(doc.querySelector('.pretty-msg-body').textContent.includes('fresh Markdown file 📄go-timing-check.md; chat reference'))
})
