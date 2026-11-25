import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { renderActivityGroup } from '../src/fleet/activity-render.mjs'

const caller = 'fleet:fixture-reader'
const message = { message_id: 7654321 }
const lookup = { filter: 'from:fixture-absent' }
const diagnostic = 'Unknown conversation names: fixture-absent'
const ctx = { agentLabel: String, getNickClass: () => '', getAgents: () => [], getTasks: () => [], viewerIsHuman: true }

function activity(callId, input, status, result) {
  return convertChatEvent({
    type: 'activity', from: caller, timestamp: '2026-01-01T12:00:00.000Z', text: 'tlda/thread',
    metadata: { tool: 'tlda/thread', input, arg: '', correlationId: callId, status, result },
  })
}

function cards(events) {
  const dom = new JSDOM(renderActivityGroup(events, ctx))
  try {
    return [...dom.window.document.querySelectorAll('.tool-line')].map(line => {
      let error, view
      for (let el = line.nextElementSibling; el && !el.matches('.tool-line'); el = el.nextElementSibling) {
        if (el.matches('.tool-error')) error = el.textContent
        if (el.hasAttribute('data-semantic-operation')) view = JSON.parse(el.dataset.semanticOperation).view
      }
      return { id: line.dataset.toolId, failed: line.classList.contains('tool-failed'), error, view }
    })
  } finally {
    dom.window.close()
  }
}

test('adjacent thread reads with empty summaries keep the error on the call that failed', () => {
  const success = activity('success', message, 'completed', { line: '1 message' })
  const failure = activity('failure', lookup, 'error', { error: diagnostic })
  for (const pair of [[success, failure], [failure, success]]) {
    const rows = cards(pair)
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.find(r => r.id === 'success'), { id: 'success', view: message, failed: false, error: undefined })
    assert.deepEqual(rows.find(r => r.id === 'failure'), { id: 'failure', view: lookup, failed: true, error: '✗ ' + diagnostic })
  }
})

test('a failure of the same read stays with its own call across interleaved start and result records', () => {
  const rows = cards([
    activity('failure', message, 'started'),
    activity('success', message, 'completed', { line: '1 message' }),
    activity('failure', message, 'error', { error: 'Read unavailable' }),
  ])
  assert.equal(rows.length, 2)
  assert.equal(rows.find(r => r.id === 'failure').error, '✗ Read unavailable')
  assert.equal(rows.find(r => r.id === 'success').failed, false)
})

test('successful pages for the same view still fold', () => {
  const rows = cards([
    activity('page-1', { ...lookup, page_size: 2 }, 'completed', { line: '2 messages' }),
    activity('page-2', { ...lookup, page_size: 3 }, 'completed', { line: '3 messages' }),
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].failed, false)
  assert.deepEqual(rows[0].view._semanticInspectedPages.map(p => p.page_size), [3])
})
