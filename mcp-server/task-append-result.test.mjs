// A task-append that has no server reply is not reported as an append.
// 2026-11-11, nsw-manager-astra: "Appended to [undefined] for undefined
// (undefined chars). Not nudged (no reason recorded)."
import assert from 'node:assert/strict'
import test from 'node:test'
import { formatTaskAppendResult } from './fleet-tools.mjs'

test('a send held locally says it is not confirmed and names the task', () => {
  const text = formatTaskAppendResult({ ok: true, queued: true, operation_id: 'op-1' }, { taskId: 'fleet:6748-mwbthu5u' })
  assert.match(text, /^Not confirmed yet: the follow-up to \[fleet:6748-mwbthu5u\]/)
  assert.match(text, /operation op-1/)
  assert.doesNotMatch(text, /undefined/)
})

test('an acknowledgement with no result is not confirmed either', () => {
  assert.match(formatTaskAppendResult({ ok: true, operation_id: 'op-2' }, { taskId: 'fleet:t' }), /^Not confirmed yet/)
})

test('a resend of a landed append says nothing was added twice', () => {
  const text = formatTaskAppendResult({ ok: true, task_id: 'fleet:t', owner: 'fleet:o', appended_chars: 5, nudged: false, nudge_skipped: 'already-appended', duplicate: true })
  assert.match(text, /^Already on \[fleet:t\]/)
})

test('a landed append still reports its facts', () => {
  assert.equal(formatTaskAppendResult({ ok: true, task_id: 'fleet:t', owner: 'fleet:o', appended_chars: 5, nudged: true }),
    'Appended to [fleet:t] for fleet:o (5 chars). fleet:o has arrived and was nudged to re-read it.')
})
