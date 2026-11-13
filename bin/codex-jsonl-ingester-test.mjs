import assert from 'node:assert/strict'
import test from 'node:test'

import { extractRecordOutputs } from './fleet-jsonl-ingester.mjs'
import { createClaudeStatusState } from '../agent-runtime/claude-status.mjs'

const TS = '2026-09-28T04:00:25.907Z'
const opts = {
  agentId: 'fleet:codex-test',
  sessionId: '01a0e629-f3ce-7de3-b930-ec240a2fa809',
  harnessKind: 'codex',
  terminalChat: false,
  backfillSearch: false,
}

test('Codex context percent uses the model context window in the rollout', () => {
  const outputs = extractRecordOutputs(opts, { timestamp: TS, type: 'event_msg', payload: {
    type: 'token_count', info: {
      last_token_usage: { input_tokens: 20139, output_tokens: 51 }, model_context_window: 258400,
    },
  } })
  assert.equal(outputs.find(o => o.type === 'context')?.contextPercent, 92)
})

function codexStatusOutputs(record, options = opts) {
  return extractRecordOutputs(options, record).filter(output => output.type === 'codexStatus')
}

test('a task_started record emits one codexStatus turn-open', () => {
  const outputs = codexStatusOutputs({
    timestamp: TS, type: 'event_msg',
    payload: { type: 'task_started', turn_id: 'turn-1', root_turn_id: 'turn-1' },
  })
  assert.equal(outputs.length, 1)
  assert.deepEqual(outputs[0].facts, {
    ts: TS, turnId: 'turn-1', turn: 'open', tool: null, callId: null, toolName: null,
  })
})

test('a task_complete record emits one codexStatus turn-close', () => {
  const outputs = codexStatusOutputs({
    timestamp: TS, type: 'event_msg',
    payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done' },
  })
  assert.equal(outputs.length, 1)
  assert.equal(outputs[0].facts.turn, 'close')
})

test('a tool call emits one codexStatus tool-open; other records emit none', () => {
  const open = codexStatusOutputs({
    timestamp: TS, type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'exec_command', call_id: 'call-1' },
  })
  assert.equal(open.length, 1)
  assert.equal(open[0].facts.tool, 'open')

  for (const record of [
    { timestamp: TS, type: 'event_msg', payload: { type: 'token_count', info: {} } },
    { timestamp: TS, type: 'turn_context', payload: { turn_id: 'turn-1' } },
  ]) {
    assert.equal(codexStatusOutputs(record).length, 0, JSON.stringify(record.payload))
  }
})

test('non-codex harnesses emit no codexStatus output', () => {
  const record = {
    timestamp: TS, type: 'event_msg',
    payload: { type: 'task_started', turn_id: 'turn-1' },
  }
  assert.equal(codexStatusOutputs(record, { ...opts, harnessKind: 'claude' }).length, 0)
})

test('Claude facts follow same-record rendered activity and close only at the final correlated outcome', () => {
  const options = { ...opts, harnessKind: 'claude', claudeStatusState: createClaudeStatusState() }
  const read = record => extractRecordOutputs(options, { timestamp: TS, sessionId: opts.sessionId, ...record })
  const opened = read({ type: 'user', uuid: 'input', message: { content: 'work' } })
  assert.equal(opened.find(o => o.type === 'claudeStatus').facts.turn, 'open')
  const final = read({ type: 'assistant', uuid: 'answer', parentUuid: 'input', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } })
  assert.ok(final.findIndex(o => o.type === 'activity') < final.findIndex(o => o.type === 'claudeStatus'))
  assert.notEqual(final.find(o => o.type === 'claudeStatus').facts.turn, 'close')
  const duration = read({ type: 'system', subtype: 'turn_duration', uuid: 'duration', parentUuid: 'answer' })
  assert.equal(duration.find(o => o.type === 'claudeStatus').facts.turn, 'close')
})
