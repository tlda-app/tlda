import test from 'node:test'
import assert from 'node:assert/strict'
import { createClaudeStatusState, extractClaudeStatusFacts } from './claude-status.mjs'
import { applyTranscriptStatusFacts, createTranscriptStatusState } from './transcript-status.mjs'

const sessionId = 'session-a', timestamp = '2026-10-25T22:42:06.897Z'
function harness() {
  const state = createClaudeStatusState()
  const read = record => extractClaudeStatusFacts({ timestamp, sessionId, isSidechain: false, ...record }, state, sessionId)
  const start = () => read({ type: 'user', uuid: 'user-a', parentUuid: 'prior', message: { content: [{ type: 'text', text: 'work' }] } })
  const end = (parentUuid = 'user-a', extra = {}) => read({ type: 'assistant', uuid: 'answer', parentUuid, message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'finished' }] }, ...extra })
  const duration = (parentUuid = 'answer') => read({ type: 'system', subtype: 'turn_duration', uuid: 'duration', parentUuid })
  return { state, read, start, end, duration }
}

test('Claude final API outcome and correlated turn-duration close only the observed current turn', () => {
  const h = harness()
  assert.equal(h.start().turn, 'open')
  h.end()
  h.read({ type: 'attachment', uuid: 'attachment', parentUuid: 'answer' })
  h.read({ type: 'system', subtype: 'stop_hook_summary', uuid: 'hook', parentUuid: 'attachment', hookErrors: [], preventedContinuation: false, stopReason: '' })
  assert.equal(h.duration('hook').turn, 'close')
})

test('API end-turn alone, tool-use stop and elapsed duration alone never produce completion', () => {
  const h = harness(); h.start()
  assert.notEqual(h.end().turn, 'close')
  const missing = harness(); missing.start()
  assert.equal(missing.duration('user-a').turn, 'unknown')
  const tool = harness(); tool.start()
  tool.read({ type: 'assistant', uuid: 'tool', parentUuid: 'user-a', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'call-a', name: 'Bash' }] } })
  assert.equal(tool.duration('tool').turn, 'unknown')
})

test('pending tools veto completion until their actual results arrive', () => {
  const h = harness(); h.start()
  const opened = h.read({ type: 'assistant', uuid: 'tool', parentUuid: 'user-a', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'call-a' }] } })
  assert.deepEqual(opened.openedToolIds, ['call-a'])
  const closed = h.read({ type: 'user', uuid: 'result', parentUuid: 'tool', message: { content: [{ type: 'tool_result', tool_use_id: 'call-a' }] } })
  assert.deepEqual(closed.closedToolIds, ['call-a'])
  h.end('result')
  assert.equal(h.duration().turn, 'close')
})

test('failed hooks, queued input and mismatched ancestry all hold', () => {
  for (const kind of ['hook', 'queue', 'old-turn']) {
    const h = harness(); h.start()
    h.end(kind === 'old-turn' ? 'some-previous-turn' : 'user-a')
    let parent = 'answer'
    if (kind === 'hook') {
      h.read({ type: 'system', subtype: 'stop_hook_summary', uuid: 'hook', parentUuid: parent, hookErrors: ['failed'], preventedContinuation: false, stopReason: '' })
      parent = 'hook'
    }
    if (kind === 'queue') h.read({ type: 'queue-operation', operation: 'enqueue' })
    assert.equal(h.duration(parent).turn, 'unknown', kind)
  }
})

test('another input supersedes an old completion and sidechains cannot close the parent', () => {
  const h = harness(); h.start(); h.end()
  h.read({ type: 'user', uuid: 'user-b', parentUuid: 'answer', message: { content: 'new work' } })
  assert.equal(h.duration('answer').turn, 'unknown')
  const child = harness(); child.start(); child.end()
  assert.equal(child.read({ type: 'system', subtype: 'turn_duration', uuid: 'child', parentUuid: 'answer', isSidechain: true }), null)
  assert.equal(child.read({ type: 'system', subtype: 'turn_duration', uuid: 'foreign', parentUuid: 'answer', sessionId: 'another-session' }).turn, 'unknown')
})

test('UUID-less assistant and hook outcomes cannot complete a turn', () => {
  for (const record of [
    { type: 'assistant', parentUuid: 'user-a', message: { stop_reason: 'end_turn', content: [] } },
    { type: 'system', subtype: 'stop_hook_summary', parentUuid: 'user-a', hookErrors: [], preventedContinuation: false, stopReason: '' },
  ]) {
    const h = harness(); h.start()
    assert.equal(h.read(record).turn, 'unknown')
    h.end()
    assert.equal(h.duration().turn, 'unknown')
  }
})

test('a stop-sequence reply closes its turn as end_turn does; a stop sequence with a tool call does not', () => {
  const h = harness(); h.start()
  h.read({ type: 'assistant', uuid: 'answer', parentUuid: 'user-a', message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'No response requested.' }] } })
  assert.equal(h.duration().turn, 'close')
  const tool = harness(); tool.start()
  tool.read({ type: 'assistant', uuid: 'answer', parentUuid: 'user-a', message: { stop_reason: 'stop_sequence', content: [{ type: 'tool_use', id: 'call-a', name: 'Bash' }] } })
  assert.equal(tool.duration().turn, 'unknown')
  const truncated = harness(); truncated.start()
  truncated.read({ type: 'assistant', uuid: 'answer', parentUuid: 'user-a', message: { stop_reason: 'max_tokens', content: [{ type: 'text', text: 'cut' }] } })
  assert.equal(truncated.duration().turn, 'unknown')
})

// The reader's present-tense answer: does the transcript, as it stands, end on
// a completed turn? Same composition the ingester worker runs.
function completedAtEnd(records) {
  const h = harness(), status = createTranscriptStatusState()
  for (const record of records) applyTranscriptStatusFacts(status, typeof record === 'function' ? record(h) : h.read(record))
  return status.completed
}
const closedTurn = [h => h.start(), h => h.end(), h => h.duration()]

test('away summaries and informational notices after a closed turn leave it completed', () => {
  assert.equal(completedAtEnd([...closedTurn,
    { type: 'system', subtype: 'away_summary', uuid: 'away', parentUuid: 'duration', content: 'summary of the closed turn' },
    { type: 'system', subtype: 'informational', uuid: 'notice', parentUuid: 'away', content: 'a notice' },
    { type: 'last-prompt' }, { type: 'ai-title' },
  ]), true)
  // The same notices inside an open turn still hold it.
  assert.equal(completedAtEnd([h => h.start(),
    { type: 'system', subtype: 'informational', uuid: 'notice', parentUuid: 'user-a' },
    h => h.end('notice'), h => h.duration()]), false)
  // New input after the notice is new work.
  assert.equal(completedAtEnd([...closedTurn,
    { type: 'system', subtype: 'away_summary', uuid: 'away', parentUuid: 'duration' },
    { type: 'queue-operation', operation: 'enqueue' },
  ]), false)
})

test('compaction while waiting for input leaves the closed turn completed', () => {
  const idleCompaction = [
    { type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: null, logicalParentUuid: 'duration', compactMetadata: { trigger: 'auto' } },
    { type: 'user', uuid: 'summary', parentUuid: 'boundary', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { content: 'summary' } },
    { type: 'attachment', uuid: 'skills', parentUuid: 'summary' },
    { type: 'system', subtype: 'informational', uuid: 'notice', parentUuid: 'skills', content: 'Compacted while idle' },
  ]
  assert.equal(completedAtEnd([...closedTurn, ...idleCompaction]), true)
  // A real prompt afterwards opens a turn as usual.
  assert.equal(completedAtEnd([...closedTurn, ...idleCompaction,
    { type: 'user', uuid: 'user-b', parentUuid: 'notice', message: { content: 'next prompt' } }]), false)
  // A summary that does not answer a boundary between turns is input.
  assert.equal(completedAtEnd([...closedTurn,
    { type: 'user', uuid: 'summary', parentUuid: 'duration', isCompactSummary: true, message: { content: 'summary' } }]), false)
  // A boundary inside an open turn still holds that turn.
  const open = harness(); open.start()
  assert.equal(open.read({ type: 'system', subtype: 'compact_boundary', uuid: 'boundary', parentUuid: 'user-a' }).turn, 'unknown')
})

test('file-history, tools-used and cost-state bookkeeping inside a turn leave its completion intact', () => {
  assert.equal(completedAtEnd([h => h.start(),
    { type: 'file-history-snapshot', messageId: 'user-a', snapshot: {}, isSnapshotUpdate: false, sessionId: undefined },
    { type: 'file-history-delta', messageId: 'user-a', trackingPath: 'notes.md', backup: {}, sessionId: undefined },
    { type: 'tools-used', tools: ['Bash'] },
    { type: 'cost-state', totalCostUSD: 0 },
    h => h.end(), h => h.duration()]), true)
})

test('a record type this reader does not know is read as bookkeeping and counted', () => {
  const h = harness(), status = createTranscriptStatusState()
  const records = [h => h.start(), { type: 'brand-new-record', v: 1 }, { type: 'brand-new-record', v: 1 },
    { type: 'another-new-record', uuid: 'new-a', parentUuid: 'user-a' }, h => h.end('new-a'), h => h.duration()]
  for (const record of records) applyTranscriptStatusFacts(status, typeof record === 'function' ? record(h) : h.read(record))
  assert.equal(status.completed, true, 'the turn still closes, and an unknown record still carries its ancestry')
  assert.deepEqual([...h.state.unrecognized], [['brand-new-record', 2], ['another-new-record', 1]])
  // The types the reader gives meaning to still hold when they are malformed.
  assert.equal(completedAtEnd([h => h.start(), { type: 'system', subtype: 'brand-new-subtype', uuid: 's', parentUuid: 'user-a' },
    h => h.end('s'), h => h.duration()]), false)
})

// Claude Code 2.1.330's bookkeeping records, in the shapes it writes them
// (measured 2026-12-01 in live transcripts): no uuid, no timestamp, a schema
// version. Before they were listed, every Claude turn read unknown and no
// Claude agent could be confirmed idle.
test('data-flow and derived-from bookkeeping inside a turn leave its completion intact', () => {
  assert.equal(completedAtEnd([h => h.start(),
    { type: 'data-flow-records', v: 1, records: [], timestamp: undefined },
    { type: 'data-flow-incomplete', v: 1, codes: [9], timestamp: undefined },
    { type: 'derived-from', v: 1, sessions: [{ type: 'claude_code_session', id: 'session-a', via: 'resume' }], timestamp: undefined },
    h => h.end(), h => h.duration()]), true)
})

// ode-target-checker, 2026-12-02: five enqueues from the session's first
// minutes were never dequeued, and the transcript holds no SessionStart record
// to clear them, so every later turn read as having pending input and the seat
// never read idle. Queued input is served before a new prompt opens a turn.
test('an enqueue older than a later prompt is not pending; one during the turn still is', () => {
  const stamp = iso => ({ timestamp: iso })
  const prompt = { type: 'user', uuid: 'user-a', parentUuid: 'prior', message: { content: [{ type: 'text', text: 'work' }] }, timestamp: '2026-12-01T21:24:32.365Z' }
  const end = { type: 'assistant', uuid: 'answer', parentUuid: 'user-a', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }, timestamp: '2026-12-01T21:25:53.428Z' }
  const duration = { type: 'system', subtype: 'turn_duration', uuid: 'duration', parentUuid: 'answer', timestamp: '2026-12-01T21:25:53.519Z' }
  const stale = [{ type: 'queue-operation', operation: 'enqueue', ...stamp('2026-11-30T08:07:24.369Z') }, { type: 'queue-operation', operation: 'enqueue', ...stamp('2026-11-30T08:09:03.378Z') }]
  assert.equal(completedAtEnd([...stale, prompt, end, duration]), true)
  const during = { type: 'queue-operation', operation: 'enqueue', ...stamp('2026-12-01T21:25:00.000Z') }
  assert.equal(completedAtEnd([...stale, prompt, during, end, duration]), false, 'input queued during the turn is still waiting')
})

test('a record written before its parent still lets the turn close once the parent arrives', () => {
  assert.equal(completedAtEnd([h => h.start(),
    { type: 'attachment', uuid: 'late-child', parentUuid: 'early-parent' },
    { type: 'attachment', uuid: 'early-parent', parentUuid: 'user-a' },
    h => h.end('late-child'), h => h.duration()]), true)
  // A parent that never arrives in this turn holds it, as a reply from another turn does.
  assert.equal(completedAtEnd([h => h.start(),
    { type: 'attachment', uuid: 'orphan', parentUuid: 'another-turn' },
    h => h.end('orphan'), h => h.duration()]), false)
})

test('the usage-limit refusal closes its turn unless a tool is still open', () => {
  const refusal = parentUuid => ({ type: 'assistant', uuid: 'answer', parentUuid, isApiErrorMessage: true, error: 'rate_limit',
    apiError: 'usage_limit_reached', apiErrorStatus: 429,
    message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: "You've hit your weekly limit" }] } })
  assert.equal(completedAtEnd([h => h.start(), refusal('user-a'), h => h.duration()]), true)
  assert.equal(completedAtEnd([h => h.start(),
    { type: 'assistant', uuid: 'tool', parentUuid: 'user-a', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'call-a', name: 'Bash' }] } },
    refusal('tool'), h => h.duration()]), false)
  // Other API errors close the turn for idle too (below), never as success.
  assert.equal(completedAtEnd([h => h.start(),
    { ...refusal('user-a'), apiError: 'overloaded', error: 'server_error' }, h => h.duration()]), true)
})

test('a turn that ended in an API error closes for idle, marked as an error', () => {
  // Measured shape: the API-error assistant record is Claude Code's final
  // reply (stop_sequence, synthetic model), followed by its own
  // turn_duration. The close carries outcome 'error'; a successful close
  // carries none.
  const apiError = (parentUuid, extra = {}) => ({ type: 'assistant', uuid: 'answer', parentUuid,
    isApiErrorMessage: true, error: 'server_error', apiError: 'overloaded', apiErrorStatus: 529,
    message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API error' }] }, ...extra })
  const h = harness(); h.start()
  assert.notEqual(h.read(apiError('user-a')).turn, 'close', 'the error record alone does not close: turn_duration declares the end')
  const closed = h.duration()
  assert.equal(closed.turn, 'close')
  assert.equal(closed.outcome, 'error')
  const clean = harness(); clean.start(); clean.end()
  assert.equal(clean.duration().outcome, undefined, 'a successful close carries no outcome')
  // Real 429s may omit apiError altogether; the record is still final.
  assert.equal(completedAtEnd([h2 => h2.start(),
    { type: 'assistant', uuid: 'answer', parentUuid: 'user-a', isApiErrorMessage: true, apiErrorStatus: 429,
      message: { model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'rate limited' }] } },
    h2 => h2.duration()]), true)
  // A tool still open when the error arrives holds, as with the usage limit.
  assert.equal(completedAtEnd([h2 => h2.start(),
    { type: 'assistant', uuid: 'tool', parentUuid: 'user-a', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'call-a', name: 'Bash' }] } },
    apiError('tool'), h2 => h2.duration()]), false)
  // An error flag on a non-assistant record is not a turn ending.
  assert.equal(completedAtEnd([h2 => h2.start(),
    { type: 'system', subtype: 'api_retry', uuid: 'retry', parentUuid: 'user-a', error: 'boom' },
    h2 => h2.end('retry'), h2 => h2.duration()]), false)
})

test('input still queued when the process exited is gone after a resume, so the next turn can close', () => {
  // guidance, 2026-11-17: 97 notifications enqueued while its process was
  // going away, none dequeued or removed, then SessionStart:resume.
  const sessionStart = (hookName, type = 'hook_success') => ({ type: 'attachment', uuid: `start-${hookName}`, parentUuid: 'prior', attachment: { type, hookEvent: 'SessionStart', hookName } })
  for (const [hookName, closes] of [['SessionStart:resume', true], ['SessionStart:startup', true], ['SessionStart:compact', false]]) {
    const h = harness()
    for (let i = 0; i < 97; i++) h.read({ type: 'queue-operation', operation: 'enqueue', content: 'notification', timestamp: '2026-11-13T22:59:32.222Z' })
    h.read({ ...sessionStart(hookName), timestamp: '2026-11-17T14:16:18.200Z' })
    h.read({ type: 'queue-operation', operation: 'enqueue', content: 'notification', timestamp: '2026-11-17T14:16:22.708Z' })
    h.read({ type: 'queue-operation', operation: 'dequeue', timestamp: '2026-11-17T14:16:22.727Z' })
    assert.equal(h.start().pendingInput, !closes, hookName)
    h.end()
    assert.equal(h.duration().turn, closes ? 'close' : 'unknown', hookName)
  }
  // Claude writes the resume record late: enqueues of the new process can come
  // before it in the file. Only what was queued before the resume is gone.
  const late = harness()
  const at = minute => `2026-11-29T06:${minute}:00.000Z`
  late.read({ type: 'queue-operation', operation: 'enqueue', timestamp: at(10) })
  late.read({ type: 'queue-operation', operation: 'enqueue', timestamp: at(30) })
  late.read({ type: 'queue-operation', operation: 'dequeue', timestamp: at(31) })
  late.read({ type: 'queue-operation', operation: 'enqueue', timestamp: at(32) })
  late.read({ type: 'queue-operation', operation: 'enqueue', timestamp: at(33) })
  late.read({ ...sessionStart('SessionStart:resume', 'hook_cancelled'), timestamp: at(29) })
  assert.equal(late.start().pendingInput, true, 'the two enqueued after the resume are still waiting')
  late.read({ type: 'queue-operation', operation: 'remove', timestamp: at(38) })
  late.read({ type: 'queue-operation', operation: 'remove', timestamp: at(38) })
  late.end()
  assert.equal(late.duration().turn, 'close', 'and once both are absorbed the turn closes')
  // A failed hook still records the new process.
  const cancelled = harness()
  cancelled.read({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-11-17T14:00:00.000Z' })
  cancelled.read({ ...sessionStart('SessionStart:resume', 'hook_cancelled'), timestamp: '2026-11-17T14:16:18.200Z' })
  cancelled.start(); cancelled.end()
  assert.equal(cancelled.duration().turn, 'close')
})
