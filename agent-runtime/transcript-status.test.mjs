import test from 'node:test'
import assert from 'node:assert/strict'
import { createTranscriptStatusState, applyTranscriptStatusFacts } from './transcript-status.mjs'
import { extractCodexStatusFacts } from './codex-activity.mjs'
import { createClaudeStatusState } from './claude-status.mjs'
import { createMuseStatusState, extractMuseStatusFacts } from './muse-status.mjs'
import { paneAllowsCompletedTurn } from './status-classifier.mjs'
import { primeTranscriptStatus, extractRecordOutputs } from '../bin/fleet-jsonl-ingester.mjs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const codex = (type, payload) => ({ timestamp: '2026-11-02T08:00:00Z', type, payload })
const open = codex('event_msg', { type: 'task_started', turn_id: 'one' })
const close = codex('event_msg', { type: 'task_complete', turn_id: 'one' })
const stateFor = records => {
  const state = createTranscriptStatusState()
  for (const record of records) applyTranscriptStatusFacts(state, extractCodexStatusFacts(record))
  return state
}

test('a current completion survives metadata, but never later input, work, or unknown records', () => {
  assert.equal(stateFor([open, close, codex('event_msg', { type: 'token_count' })]).completed, true)
  for (const newer of [
    codex('event_msg', { type: 'user_message' }),
    codex('response_item', { type: 'reasoning' }),
    codex('event_msg', { type: 'unrecognized-event' }),
    codex('event_msg', { type: 'task_started', turn_id: 'two' }),
  ]) assert.equal(stateFor([open, close, newer]).completed, false)
  assert.equal(stateFor([close]).completed, false)
  assert.equal(stateFor([open, codex('event_msg', { type: 'task_complete', turn_id: 'other' })]).completed, false)
})

test('unfinished tools and queued input veto a matching terminal', () => {
  const tool = codex('response_item', { type: 'function_call', name: 'exec', call_id: 'call' })
  assert.equal(stateFor([open, tool, close]).completed, false)
  const result = codex('response_item', { type: 'function_call_output', call_id: 'call' })
  assert.equal(stateFor([open, tool, result, close]).completed, true)
  assert.equal(stateFor([open, codex('event_msg', { type: 'user_message' }), close]).completed, false)
})

test('a completed turn records when it ended, and later work clears it', () => {
  const state = stateFor([open, { ...close, timestamp: '2026-11-02T08:05:00Z' }, codex('event_msg', { type: 'token_count' })])
  assert.equal(state.completed, true)
  assert.equal(state.completedAtMs, Date.parse('2026-11-02T08:05:00Z'))
  applyTranscriptStatusFacts(state, extractCodexStatusFacts(codex('event_msg', { type: 'user_message' })))
  assert.equal(state.completed, false)
  assert.equal(state.completedAtMs, null)
})

test('cold prefix and live tail use one extractor state without replaying activity', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'transcript-status-'))
  const jsonlPath = path.join(dir, 'session.jsonl')
  const bytes = [open, close].map(JSON.stringify).join('\n') + '\n'
  const w = { jsonlPath, harnessKind: 'codex', sessionId: 'one', claudeStatusState: createClaudeStatusState(), transcriptStatusState: createTranscriptStatusState() }
  try {
    await writeFile(jsonlPath, bytes)
    await primeTranscriptStatus(w, Buffer.byteLength(bytes))
    assert.equal(w.transcriptStatusState.completed, true)
    extractRecordOutputs(w, codex('event_msg', { type: 'user_message' }))
    assert.equal(w.transcriptStatusState.completed, false)
    await writeFile(jsonlPath, bytes + '{bad json}\n')
    await assert.rejects(primeTranscriptStatus(w, Buffer.byteLength(bytes + '{bad json}\n')))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('a record holding U+2028 or U+2029 is one record, not two halves that fail to parse', async () => {
  // JSON allows both separators unescaped inside a string; readline breaks a
  // line at them. A Codex transcript quoting a textbook held one, and its tail
  // failed to start on every retry, so the agent could never be confirmed idle.
  const dir = await mkdtemp(path.join(tmpdir(), 'transcript-status-'))
  const jsonlPath = path.join(dir, 'session.jsonl')
  const quoted = codex('response_item', { type: 'message', content: 'chapter 4.4-4.5\u2028\u2029section 6' })
  const bytes = [open, quoted, close].map(JSON.stringify).join('\n') + '\n'
  assert.ok(bytes.includes('\u2028') && bytes.includes('\u2029'))
  const w = { jsonlPath, harnessKind: 'codex', sessionId: 'one', claudeStatusState: createClaudeStatusState(), transcriptStatusState: createTranscriptStatusState() }
  try {
    await writeFile(jsonlPath, bytes)
    await primeTranscriptStatus(w, Buffer.byteLength(bytes))
    assert.equal(w.transcriptStatusState.completed, true)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Muse closes only its own completed run with all intents and tasks settled', () => {
  const muse = createMuseStatusState(), state = createTranscriptStatusState()
  const read = (payload_type, payload) => applyTranscriptStatusFacts(state,
    extractMuseStatusFacts({ recorded_at: 1793606400000000, payload_type, payload }, muse))
  const run = event => read('runtime.session', { kind: 'run', run_id: 'one', event })
  read('runtime.user_intent.accepted', { intent_id: 'intent' })
  run({ kind: 'started' })
  read('runtime.user_intent.materialized', { intent_id: 'intent' })
  applyTranscriptStatusFacts(state, extractMuseStatusFacts({ retained_marker: 'omitted_live_only',
    omitted_record: { payload_type: 'runtime.session', payload_kind: 'task', omission_class: 'task_tool_delta_v1' } }, muse))
  run({ kind: 'terminal', terminal: 'completed' })
  assert.equal(state.completed, true)
  read('runtime.user_intent.accepted', { intent_id: 'next' })
  assert.equal(state.completed, false)
  run({ kind: 'started' })
  run({ kind: 'terminal', terminal: 'completed' })
  assert.equal(state.completed, false)
  read('runtime.user_intent.materialized', { intent_id: 'next' })
  run({ kind: 'started' })
  read('runtime.session', { kind: 'task', run_id: 'one', event: { kind: 'started', task_id: 'tool' } })
  run({ kind: 'terminal', terminal: 'completed' })
  assert.equal(state.completed, false)
})

test('Muse session naming is bookkeeping; unfinished execution tasks still veto completion', () => {
  const muse = createMuseStatusState(), state = createTranscriptStatusState()
  const read = (payload_type, payload) => applyTranscriptStatusFacts(state,
    extractMuseStatusFacts({ recorded_at: 1793606400000000, payload_type, payload }, muse))
  const task = event => read('runtime.session.task', { event })
  const run = event => read('runtime.session', { kind: 'run', run_id: 'one', event })
  task({ kind: 'proposed', task_id: 'name', task_kind: 'session_name.allocate' })
  task({ kind: 'accepted', task_id: 'name' })
  task({ kind: 'started', task_id: 'name' })
  run({ kind: 'started' })
  run({ kind: 'terminal', terminal: 'completed' })
  assert.equal(state.completed, true)
  task({ kind: 'proposed', task_id: 'execution', task_kind: 'tool_execution' })
  task({ kind: 'started', task_id: 'execution' })
  run({ kind: 'started' })
  run({ kind: 'terminal', terminal: 'completed' })
  assert.equal(state.completed, false)
})

test('Muse completed-turn pane admits the observed empty hint but vetoes real drafts and dialogs', () => {
  const footer = '\n─────────────────\n  muse-wonder-full-1.0 · max · /example/work · YOLO'
  const empty = 'A retained answer.\n\x1b[38;2;251;191;36m❯\x1b[0m \x1b[38;2;103;108;116m/tasks shows workflows, subagents and terminals in one place\x1b[0m' + footer
  assert.equal(paneAllowsCompletedTurn('muse', empty), true)
  const noResetHint = 'A retained answer.\n\x1b[38;2;251;191;36m❯ \x1b[38;2;103;108;116m/resume reopens a past session (--last for the latest)\x1b[39m' + footer
  assert.equal(paneAllowsCompletedTurn('muse', noResetHint), true)
  assert.equal(paneAllowsCompletedTurn('muse', noResetHint.replace('/resume', '\x1b[38;2;204;211;219mdraft /resume')), false)
  assert.equal(paneAllowsCompletedTurn('muse', 'Answer.\n❯ pending input' + footer), false)
  assert.equal(paneAllowsCompletedTurn('muse', empty.replace('❯', '❯ draft ')), false)
  assert.equal(paneAllowsCompletedTurn('muse', empty + '\nEnter to confirm'), false)
  assert.equal(paneAllowsCompletedTurn('muse', empty + '\nesc to interrupt'), false)
})

test('agy completed-turn pane admits the feedback survey in place of the composer, not a live turn', () => {
  const footer = '\n? for shortcuts                                            Gemini 4 Argon · high'
  const survey = '      SlidesNavigator.tsx:285.\n\n\n How\'s the CLI experience so far? Help us improve:\n [1] Good  [2] Fine  [3] Bad  [0] Skip\n' + footer
  assert.equal(paneAllowsCompletedTurn('agy', survey), true)
  assert.equal(paneAllowsCompletedTurn('agy', survey.replace('? for shortcuts', 'esc to cancel')), false)
  assert.equal(paneAllowsCompletedTurn('agy', survey + '\nRun this command?'), false)
  assert.equal(paneAllowsCompletedTurn('agy', survey.replace(' [1] Good', ' [1] Good  [4] Other')), false)
})
