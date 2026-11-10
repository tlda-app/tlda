import test from 'node:test'
import assert from 'node:assert/strict'
import { chatCardMarkdown } from '../src/fleet/chat-card-markdown.mjs'

const kill = { type: 'kill-session', from: 'fleet:dan', recipients: ['fleet:a4f62a43'], text: 'Killed prec-scribe' }

test('a kill card names who asked when the server recorded it', () => {
  const card = chatCardMarkdown(kill, { requested_by: 'fleet:dan' }, { fromLabel: 'dan', recipientLabels: ['prec-scribe'] })
  assert.equal(card.markdown, '**⚡ Session killed: prec-scribe by dan**')
})

test('a kill with no recorded requester names no one', () => {
  const card = chatCardMarkdown({ ...kill, from: 'fleet:dhirsh3' }, {}, { fromLabel: 'dhirsh3', recipientLabels: ['prec-scribe'] })
  assert.equal(card.markdown, '**⚡ Session killed: prec-scribe**')
})
