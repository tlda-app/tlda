import assert from 'node:assert/strict'
import test from 'node:test'

import { buildDaemonActivityRecord } from '../server/lib/daemon-activity-ingest.mjs'
import { sortChatMessagesChronologically } from '../src/fleet/chat-ordering.mjs'

test('late activity stays after newer chat while preserving its original source time', () => {
  // The natural chief-panel episode: source text was emitted before two chat
  // rows, then reached the fleet server after both had already arrived.
  const sourceTime = '2026-10-21T20:38:46.578Z'
  const receivedTime = '2026-10-21T20:39:25.096Z'
  const activity = buildDaemonActivityRecord({
    agent_id: 'fleet:agent', tool: '_text', arg: 'progress',
    ts: sourceTime, operation_id: 'late-activity',
  }, { serverReceivedAtMs: Date.parse(receivedTime) })
  const chats = [
    { _dbId: 1, type: 'chat', timestamp: '2026-10-21T20:38:46.798Z' },
    { _dbId: 2, type: 'chat', timestamp: '2026-10-21T20:39:19.564Z' },
  ]
  const inserted = { ...activity, _dbId: 3 }

  assert.equal(activity.timestamp, receivedTime)
  assert.equal(activity.metadata.activityLatency.jsonlTs, sourceTime)
  assert.equal(activity.metadata.client_operation_id, 'late-activity')
  assert.deepEqual(sortChatMessagesChronologically([...chats, inserted]).map(row => row._dbId), [1, 2, 3])
  // Positive control: the same renderer puts the old provenance behind chat.
  assert.deepEqual(sortChatMessagesChronologically([...chats, { ...inserted, timestamp: sourceTime }]).map(row => row._dbId), [3, 1, 2])
})

test('new historical activity uses its receipt time without losing source chronology', () => {
  const sourceTime = '2026-10-20T09:00:00.000Z'
  const receivedTime = '2026-10-21T20:39:25.096Z'
  const activity = buildDaemonActivityRecord({
    agent_id: 'fleet:agent', tool: 'Read', historical: true,
    ts: sourceTime, operation_id: 'history-operation',
  }, { serverReceivedAtMs: Date.parse(receivedTime) })

  assert.equal(activity.timestamp, receivedTime)
  assert.equal(activity.metadata.activityLatency.jsonlTs, sourceTime)
  assert.equal(activity.metadata.client_operation_id, 'history-operation')
})
