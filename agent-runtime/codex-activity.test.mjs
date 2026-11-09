import assert from 'node:assert/strict'
import test from 'node:test'

import { harnessFactsToEnvelope, extractCodexStatusFacts } from './codex-activity.mjs'
import { applyTranscriptStatusFacts, createTranscriptStatusState } from './transcript-status.mjs'
import { EVIDENCE_SOURCE } from '../daemon/agent-evidence.mjs'

const TS = '2026-09-28T04:00:25.907Z'
const AGENT = 'fleet:test-agent'

test('task_started opens a turn with its id', () => {
  assert.deepEqual(
    extractCodexStatusFacts({
      timestamp: TS, type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1', root_turn_id: 'turn-1' },
    }),
    { ts: TS, turnId: 'turn-1', turn: 'open', tool: null, callId: null, toolName: null },
  )
})

test('task_complete closes a turn with its id', () => {
  assert.deepEqual(
    extractCodexStatusFacts({
      timestamp: TS, type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done' },
    }),
    { ts: TS, turnId: 'turn-1', turn: 'close', tool: null, callId: null, toolName: null },
  )
})

test('all three tool-call shapes open a tool', () => {
  for (const callType of ['custom_tool_call', 'function_call', 'tool_search_call']) {
    assert.deepEqual(
      extractCodexStatusFacts({
        timestamp: TS, type: 'response_item',
        payload: { type: callType, name: 'exec_command', call_id: 'call-1' },
      }),
      { ts: TS, turnId: null, turn: null, tool: 'open', callId: 'call-1', toolName: 'exec_command' },
    )
  }
})

test('all three tool-output shapes close a tool', () => {
  for (const outType of ['custom_tool_call_output', 'function_call_output', 'tool_search_output']) {
    assert.deepEqual(
      extractCodexStatusFacts({
        timestamp: TS, type: 'response_item',
        payload: { type: outType, call_id: 'call-1', output: 'ok' },
      }),
      { ts: TS, turnId: null, turn: null, tool: 'close', callId: 'call-1', toolName: null },
    )
  }
})

test('non-edge records carry no status signal', () => {
  const records = [
    { timestamp: TS, type: 'session_meta', payload: { id: 'thread-1' } },
    { timestamp: TS, type: 'turn_context', payload: { turn_id: 'turn-1' } },
    { timestamp: TS, type: 'world_state', payload: {} },
    { timestamp: TS, type: 'token_usage_record', payload: {} },
    { timestamp: TS, type: 'event_msg', payload: { type: 'token_count', info: {} } },
    { timestamp: TS, type: 'event_msg', payload: { type: 'thread_settings_applied' } },
    { timestamp: TS, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', item: { type: 'McpToolCall' } } },
    { timestamp: TS, type: 'response_item', payload: { type: 'additional_tools', id: 'at_1', role: 'developer', tools: [] } },
  ]
  for (const record of records) {
    assert.equal(extractCodexStatusFacts(record), null, JSON.stringify(record.payload))
  }
})

test('tool calls and outputs without a usable identity invalidate completion', () => {
  for (const type of ['custom_tool_call', 'function_call', 'tool_search_call',
    'custom_tool_call_output', 'function_call_output', 'tool_search_output']) {
    for (const call_id of [undefined, null, '', 42, 'x'.repeat(257)]) {
      assert.deepEqual(extractCodexStatusFacts({ timestamp: TS, type: 'response_item',
        payload: { type, name: 'exec_command', call_id } }), { ts: TS, turn: 'unknown' })
    }
  }
})

test('task edges without a turn id are not edges', () => {
  assert.equal(extractCodexStatusFacts({ timestamp: TS, type: 'event_msg', payload: { type: 'task_started' } }).turn, 'unknown')
  assert.equal(extractCodexStatusFacts({ timestamp: TS, type: 'event_msg', payload: { type: 'task_complete' } }).turn, 'unknown')
})

test('input, reasoning and message work clear completion; unknown outcomes hold', () => {
  for (const record of [
    { type: 'event_msg', payload: { type: 'user_message' } },
    { type: 'response_item', payload: { type: 'reasoning' } },
    { type: 'response_item', payload: { type: 'message' } },
  ]) assert.equal(extractCodexStatusFacts({ timestamp: TS, ...record }).work, true)
  for (const record of [
    { type: 'event_msg', payload: { type: 'error' } },
    { type: 'event_msg', payload: { type: 'new-unknown-shape' } },
  ]) assert.equal(extractCodexStatusFacts({ timestamp: TS, ...record }).turn, 'unknown')
})

test('turn open maps to a thinking envelope on the transcript source', () => {
  const envelope = harnessFactsToEnvelope(
    { ts: TS, turnId: 'turn-1', turn: 'open', tool: null, callId: null, toolName: null },
    AGENT,
  )
  assert.deepEqual(envelope, {
    agentId: AGENT, source: EVIDENCE_SOURCE.TRANSCRIPT, atMs: Date.parse(TS), activity: 'thinking', turnId: 'turn-1', pendingInput: false,
  })
})

test('turn close maps to an idle envelope', () => {
  const envelope = harnessFactsToEnvelope(
    { ts: TS, turnId: 'turn-1', turn: 'close', tool: null, callId: null, toolName: null },
    AGENT,
  )
  assert.deepEqual(envelope, {
    agentId: AGENT, source: EVIDENCE_SOURCE.TRANSCRIPT, atMs: Date.parse(TS), activity: 'idle', turnId: 'turn-1', completed: true,
  })
})

test('tool open maps to an active envelope carrying the tool name', () => {
  const envelope = harnessFactsToEnvelope(
    { ts: TS, turnId: null, turn: null, tool: 'open', callId: 'call-1', toolName: 'exec_command' },
    AGENT,
  )
  assert.deepEqual(envelope, {
    agentId: AGENT, source: EVIDENCE_SOURCE.TRANSCRIPT, atMs: Date.parse(TS), activity: 'active', tool: 'exec_command', openedToolIds: ['call-1'],
  })
})

test('tool close carries its id; malformed facts stay silent', () => {
  assert.deepEqual(harnessFactsToEnvelope(
    { ts: TS, turnId: null, turn: null, tool: 'close', callId: 'call-1', toolName: null }, AGENT),
  { agentId: AGENT, source: EVIDENCE_SOURCE.TRANSCRIPT, atMs: Date.parse(TS), activity: 'active', closedToolIds: ['call-1'] })
  assert.equal(harnessFactsToEnvelope(null, AGENT), null)
  assert.equal(harnessFactsToEnvelope(
    { ts: TS, turnId: 'turn-1', turn: 'open', tool: null, callId: null, toolName: null }, null), null)
  assert.equal(harnessFactsToEnvelope(
    { ts: TS, turnId: 'turn-1', turn: 'open', tool: null, callId: null, toolName: null }, ''), null)
  assert.equal(harnessFactsToEnvelope(
    { ts: 'not a time', turnId: 'turn-1', turn: 'open', tool: null, callId: null, toolName: null }, AGENT), null)
  assert.equal(harnessFactsToEnvelope(
    { ts: null, turnId: 'turn-1', turn: 'open', tool: null, callId: null, toolName: null }, AGENT), null)
  assert.equal(harnessFactsToEnvelope(
    { ts: TS, turnId: null, turn: 'open', tool: null, callId: null, toolName: null }, AGENT), null)
  assert.equal(harnessFactsToEnvelope(
    { ts: TS, turnId: null, turn: null, tool: 'open', callId: 'call-1', toolName: null }, AGENT), null)
})

test('string input parses; undecodable values stay silent and a timestamped unknown event invalidates idle', () => {
  assert.deepEqual(
    extractCodexStatusFacts(JSON.stringify({
      timestamp: TS, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-9' },
    })),
    { ts: TS, turnId: 'turn-9', turn: 'open', tool: null, callId: null, toolName: null },
  )
  assert.equal(extractCodexStatusFacts('not json'), null)
  assert.equal(extractCodexStatusFacts(null), null)
  assert.equal(extractCodexStatusFacts(42), null)
  assert.deepEqual(extractCodexStatusFacts({ timestamp: TS, type: 'event_msg' }), { ts: TS, turn: 'unknown' })
})

test('a turn compacted mid-way still closes on its own task_complete, unless a tool is open', () => {
  const run = records => {
    const status = createTranscriptStatusState()
    for (const record of records) applyTranscriptStatusFacts(status, extractCodexStatusFacts({ timestamp: TS, ...record }))
    return status.completed
  }
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }
  const compacted = { type: 'compacted', payload: { message: '', replacement_history: [] } }
  const complete = { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }
  assert.equal(run([start, compacted, { type: 'response_item', payload: { type: 'message' } }, complete]), true)
  assert.equal(run([start, { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call-1' } },
    compacted, complete]), false)
  assert.equal(run([start, compacted, { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } }]), false)
})
