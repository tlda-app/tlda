import test from 'node:test'
import assert from 'node:assert/strict'

import { formatAttentionReceipt } from './inbox-attention.mjs'

test('a dead recipient omits the stale inbox-status bracket', () => {
  assert.equal(
    formatAttentionReceipt({
      recipientLabel: 'gone',
      status: 'available',
      delivery: 'accepted',
      priority: 'normal',
      reason: 'recipient is dead — reanimate it to deliver',
      recipientDead: true,
    }),
    'Accepted for gone. It was not delivered: recipient is dead — reanimate it to deliver.'
  )
})

test('a live blocked recipient keeps its bracket', () => {
  assert.equal(
    formatAttentionReceipt({
      recipientLabel: 'starting',
      status: 'available',
      delivery: 'accepted',
      priority: 'normal',
      reason: 'recipient is a pending shell',
      recipientDead: false,
    }),
    'Accepted for starting [available]. It was not delivered: recipient is a pending shell.'
  )
})

test('a notified recipient is unchanged', () => {
  assert.equal(
    formatAttentionReceipt({
      recipientLabel: 'live',
      status: 'available',
      delivery: 'notified',
      priority: 'normal',
      recipientDead: false,
    }),
    'Notify queued for live [available].'
  )
})

test('a hibernating recipient reports a requested wake, not delivery or process startup', () => {
  const shown = formatAttentionReceipt({ recipientLabel: 'sleeping', delivery: 'accepted',
    wake_request: { requested_at: '2026-11-16T13:31:43.532Z', daemon_connected: true },
  })
  assert.match(shown, /Recipient is hibernating; notification queued; automatic wake requested at 2026-11-16T13:31:43.532Z \(daemon confirmation pending\). Delivery is pending\./)
  assert.doesNotMatch(shown, /not delivered|wake started/)
})

test('a wake request for a disconnected daemon stays explicitly queued', () => {
  const shown = formatAttentionReceipt({ recipientLabel: 'sleeping', delivery: 'accepted',
    wake_request: { requested_at: '2026-11-16T13:31:43.532Z', daemon_connected: false },
  })
  assert.match(shown, /queued for the disconnected daemon/)
  assert.match(shown, /Delivery is pending/)
})

// Read through the namespace so the receipt text is what fails, not the import.
const attention = await import('./inbox-attention.mjs')
const noChannelReceipt = mcpConnected => formatAttentionReceipt({
  recipientLabel: 'recipient',
  status: 'available',
  delivery: 'accepted',
  reason: attention.channelSymptomTerms?.({ symptom: 'no-channel', observedAt: '2026-11-23T17:00:00.000Z', mcpConnected, heldFor: '2h' }),
})

test('a no-channel receipt says the notification is held on the broker, not that it has no reader', () => {
  assert.equal(
    noChannelReceipt(false),
    "Accepted for recipient [available]. It was not delivered: recipient's MCP is not connected; the notification is held on the broker for up to 2h and delivered when it reconnects (broker observed no-channel at 2026-11-23T17:00:00.000Z).",
  )
})

test('a no-channel receipt for a recipient whose MCP is connected names the closed reader', () => {
  assert.equal(
    noChannelReceipt(true),
    "Accepted for recipient [available]. It was not delivered: recipient's MCP is connected but not reading notifications; the notification is held on the broker for up to 2h until its notification reader binds, which a closed reader does only when the MCP restarts (broker observed no-channel at 2026-11-23T17:00:00.000Z).",
  )
})

test('a channel-silent receipt keeps its wording', () => {
  assert.equal(
    attention.channelSymptomTerms?.({ symptom: 'channel-silent', observedAt: '2026-11-23T17:00:00.000Z', mcpConnected: true, heldFor: '2h' }),
    "recipient's channel is not acknowledging notifications (broker observed channel-silent at 2026-11-23T17:00:00.000Z)",
  )
})
