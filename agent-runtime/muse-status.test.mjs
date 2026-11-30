import test from 'node:test'
import assert from 'node:assert/strict'
import { createMuseStatusState, extractMuseStatusFacts } from './muse-status.mjs'
import { applyTranscriptStatusFacts, createTranscriptStatusState } from './transcript-status.mjs'

// Record shapes measured from real muse session stores: a run that ended in
// an API error still writes its durable terminal (terminal: 'failed' with
// the API error as reason, after model_failure_terminal_intent), exactly as
// a successful run writes terminal: 'completed'. For idle purposes the turn
// is over either way; the outcome stays on the fact so completion is never
// read as success.
const at = 1_763_000_000_000_000
const rec = (payload_type, payload, i = 0) => ({ recorded_at: at + i * 1_000_000, payload_type, payload })
const started = (runId = 'run-1') => rec('runtime.session', { kind: 'run', run_id: runId, event: { kind: 'started' } })
const terminal = (runId, outcome, i = 9) => rec('runtime.session', { kind: 'run', run_id: runId, event: { kind: 'terminal', terminal: outcome, reason: outcome === 'failed' ? 'API error 400: encrypted_content expired' : null } }, i)

function run(records) {
  const state = createMuseStatusState()
  return records.map(r => extractMuseStatusFacts(r, state))
}

test('a failed run terminal closes the turn for idle, carrying its outcome', () => {
  const facts = run([started(), terminal('run-1', 'failed')])
  assert.equal(facts[0].turn, 'open')
  assert.equal(facts[1].turn, 'close')
  assert.equal(facts[1].outcome, 'failed')
})

test('a cancelled run terminal closes the turn for idle, carrying its outcome', () => {
  const facts = run([started(), terminal('run-1', 'cancelled')])
  assert.equal(facts[1].turn, 'close')
  assert.equal(facts[1].outcome, 'cancelled')
})

test('a completed run terminal closes with no outcome: success needs no marker', () => {
  const facts = run([started(), terminal('run-1', 'completed')])
  assert.equal(facts[1].turn, 'close')
  assert.equal(facts[1].outcome, undefined)
})

test('a failed terminal feeds the idle store as a completed turn', () => {
  const state = createTranscriptStatusState()
  for (const facts of run([started(), terminal('run-1', 'failed')])) applyTranscriptStatusFacts(state, facts)
  assert.equal(state.completed, true)
  assert.equal(Number.isFinite(state.completedAtMs), true)
})

test('an unrecognized terminal, a foreign run, and open tasks still hold', () => {
  assert.equal(run([started(), terminal('run-1', 'exploded')])[1].turn, 'unknown')
  assert.equal(run([started(), terminal('run-2', 'failed')])[1].turn, 'unknown')
  const state = createMuseStatusState()
  extractMuseStatusFacts(started(), state)
  extractMuseStatusFacts(rec('runtime.session', { kind: 'task', event: { kind: 'started', task_id: 'task-1' } }, 1), state)
  assert.equal(extractMuseStatusFacts(terminal('run-1', 'failed', 2), state).turn, 'unknown')
})
