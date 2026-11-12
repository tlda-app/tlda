import assert from 'node:assert/strict'
import test from 'node:test'
import { isChatEventVisible, visibleChatEvents } from '../src/fleet/fleet-chat-visibility.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { renderChatLine } from '../src/fleet/chat-render.mjs'

test('an agent build failure stays in agent history without appearing in the human conversation', () => {
  const event = {
    id: 7, type: 'chat', from: 'fleet:tlda', recipients: ['fleet:writer'],
    text: 'Build failed: include missing\nStack trace: compiler frame',
    metadata: { type: 'build_result', buildFailed: 'include missing\nStack trace: compiler frame' },
  }
  const recorded = structuredClone(event)
  const message = convertChatEvent(event)
  assert.equal(isChatEventVisible(message, true), false)
  assert.equal(renderChatLine(message, { viewerIsHuman: true }), '')
  assert.equal(isChatEventVisible(message, false), true)
  assert.deepEqual(event, recorded)
  assert.equal(message.metadata.buildFailed, recorded.metadata.buildFailed)
  assert.deepEqual(message.recipients, recorded.recipients)
})

test('diagnostic classification survives conversion for lint, scratch builds and tool failures', () => {
  for (const metadata of [
    { type: 'build_result', lintFindings: [{ text: 'agent finding' }] },
    { type: 'scratch_build_failed' },
    { type: 'build_unattributed' },
  ]) {
    assert.equal(isChatEventVisible(convertChatEvent({ type: 'chat', from: 'fleet:tlda', metadata }), true), false)
  }
  const activity = { type: 'activity', from: 'fleet:writer', metadata: { status: 'failed', tool: 'exec' } }
  assert.equal(isChatEventVisible(convertChatEvent(activity), true), false)
  assert.equal(isChatEventVisible(activity, false), true)
})

test('user save conflicts, ordinary discussion and successful builds remain visible', () => {
  for (const event of [
    { type: 'chat', from: 'fleet:reader', text: 'The build failed' },
    { type: 'chat', from: 'fleet:tlda', metadata: { type: 'source_conflict' }, text: 'Your save was refused' },
    { type: 'chat', from: 'fleet:tlda', metadata: { type: 'build_result', errors: [], lintFindings: [] } },
  ]) assert.equal(isChatEventVisible(event, true), true)
})

test('removing a tool failure cannot leave its start looking permanently unfinished', () => {
  const start = { type: 'activity', metadata: { status: 'started', correlationId: 'call-one' } }
  const failure = { type: 'activity', metadata: { status: 'failed', correlationId: 'call-one' } }
  const ordinary = { type: 'chat', from: 'fleet:writer', text: 'The document is updated.' }
  const events = [start, failure, ordinary]
  assert.deepEqual(visibleChatEvents(events, true), [ordinary])
  assert.deepEqual(visibleChatEvents(events, false), events)
})

test('a completed or unlabelled tool result with an error is still an agent failure', () => {
  for (const status of ['completed', undefined]) {
    const metadata = { status, correlationId: 'failed-read', tool: 'read', result: { error: 'read failed' } }
    const raw = { type: 'activity', from: 'fleet:writer', metadata }
    const converted = convertChatEvent(structuredClone(raw))
    const stored = { ...raw, metadata: JSON.stringify(metadata) }
    for (const event of [raw, converted, stored]) {
      assert.equal(isChatEventVisible(event, true), false)
      assert.equal(isChatEventVisible(event, false), true)
    }
  }
  assert.equal(isChatEventVisible({ type: 'activity', metadata: { status: 'completed', result: { text: 'read succeeded' } } }), true)
})

test('a failed call cannot remove another sender’s activity with the same call id', () => {
  const activity = (from, status) => ({ type: 'activity', from, metadata: { status, correlationId: 'call-one' } })
  const failed = [activity('fleet:first', 'started'), activity('fleet:first', 'failed')]
  const successful = [activity('fleet:second', 'started'), activity('fleet:second', 'completed')]
  for (const convert of [event => event, event => convertChatEvent(structuredClone(event))]) {
    assert.deepEqual(visibleChatEvents([...failed, ...successful].map(convert)), successful.map(convert))
  }
})
