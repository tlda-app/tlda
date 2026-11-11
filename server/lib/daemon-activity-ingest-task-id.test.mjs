import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeDaemonActivityEvent } from './daemon-activity-ingest.mjs'

// A delegation by file names no task in its arguments; the card reads the
// brief from the task its result names. 2026-11-10: prec-scribe's mint of
// nsw-calc-argon showed no brief because the result never crossed.
test("a delegation's result task id crosses, and its result text does not", () => {
  const event = normalizeDaemonActivityEvent({
    tool: 'tlda/delegate', arg: '', input: { mint: { name: 'nsw-calc-argon' }, file: 'brief.md', selector: 'brief' },
    prettyResult: 'Minted nsw-calc-argon and delegated [fleet:7340-mw9o6fq2] to fleet:734068af', status: 'completed', correlationId: 'toolu_1',
  })
  assert.equal(event.metadata.resultTaskId, 'fleet:7340-mw9o6fq2')
  assert.equal(event.metadata.prettyResult, undefined)
})

test('other tools carry no result task id', () => {
  const event = normalizeDaemonActivityEvent({ tool: 'Bash', arg: 'ls', input: { command: 'ls' }, prettyResult: 'fleet:7340-mw9o6fq2', status: 'completed' })
  assert.equal(event.metadata.resultTaskId, undefined)
})

test("a call's result digest crosses to the card", () => {
  const event = normalizeDaemonActivityEvent({ tool: 'Bash', arg: 'false', input: { command: 'false' }, status: 'error', correlationId: 'c1',
    result: { error: 'exit 1', edits: [{ file: '/x/deck.qmd', diff: '-a\n+b' }] } })
  assert.deepEqual(event.metadata.result, { error: 'exit 1', edits: [{ file: '/x/deck.qmd', diff: '-a\n+b' }] })
})
