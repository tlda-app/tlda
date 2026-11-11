// Muse rows read as what happened: normalised inputs, and the digest of what
// each call did (shared/activity-result.mjs) for its card.
//
// Fixtures are small real-shaped records in the shapes observed across live
// sessions on 2026-11-10/11: commits carry JSON args strings, terminals carry
// no tool_name (the name resolves from the commit), bash results are JSON
// {exit_code, output}, read results are `N|`-prefixed lines.
import assert from 'node:assert/strict'
import test from 'node:test'

import { createMuseRecordParser } from './muse-activity.mjs'
import { createActivityExtractor } from './jsonl-event-extract.mjs'
import { extractActivityEvents as extractLegacy } from '../daemon/activity-events.mjs'
import { mspViewNotificationToParserRecords } from './muse-serve-events.mjs'

const TS = 1789273076102828 // 2026-09-13T04:17:56.102Z

function record(payloadType, payload, recordedAt = TS) {
  return { id: 'record-id', recorded_at: recordedAt, payload_type: payloadType, payload }
}

const commit = (callId, name, args) => record('runtime.session', {
  kind: 'run',
  event: { kind: 'assistant_tool_calls_committed', tool_calls: [{ call_id: callId, name, args: JSON.stringify(args) }] },
})

const terminal = (callId, outcome = { kind: 'completed' }) => record('tool_batch.effect.terminal', {
  record: { kind: 'terminal', call_id: callId, outcome },
})

const batch = (callId, text) => record('runtime.session', {
  kind: 'run',
  event: { kind: 'tool_result_batch_committed', results: [{ tool_call_id: callId, tool_call_index: 0, text }] },
})

// One parsed event per extraction call, as every production path feeds them.
function runAll(records, extractor = createActivityExtractor()) {
  const parse = createMuseRecordParser()
  const events = []
  for (const rec of records) {
    const ev = parse(rec)
    if (ev) events.push(...extractor.extractActivityEvents([ev]))
  }
  return events
}

const BASH_OK = JSON.stringify({ chunk_id: 'exec-1-1', command: 'ls', description: 'List files', exit_code: 0, terminal_status: 'completed', output: 'a\nb\n' })

test('a bash row keeps the agent description of the call', () => {
  const events = runAll([
    commit('c-bash', 'bash', { command: 'ls', description: 'List files' }),
    terminal('c-bash'),
  ])
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].input, { command: 'ls', description: 'List files' })
})

test('a bash exit 0 lands on the row as its outcome line', () => {
  const events = runAll([
    commit('c-ok', 'bash', { command: 'ls', description: 'List files' }),
    terminal('c-ok'),
    batch('c-ok', BASH_OK),
  ])
  assert.equal(events.length, 2)
  const [row, completion] = events
  assert.equal(completion.correlationId, row.correlationId)
  assert.deepEqual(completion.result, { line: 'exit 0' })
})

test('a non-zero bash exit lands as the row failure, with the output behind it', () => {
  const text = JSON.stringify({ chunk_id: 'exec-2-1', exit_code: 3, terminal_status: 'completed', output: '\nno such file\nmore\n' })
  const events = runAll([
    commit('c-exit', 'bash', { command: 'false', description: 'Fail' }),
    terminal('c-exit'),
    batch('c-exit', text),
  ])
  assert.equal(events.length, 2)
  assert.deepEqual(events[1].result, { error: 'exit 3: no such file' })
})

test('a bash result that is not JSON leaves the row without a completion', () => {
  const events = runAll([
    commit('c-plain', 'bash', { command: 'echo hi' }),
    terminal('c-plain'),
    batch('c-plain', 'hi\n'),
  ])
  assert.equal(events.length, 1)
})

test('a failed call reads as failed on its own row, with the harness reason', () => {
  const events = runAll([
    commit('c-fail', 'search', { pattern: 'x', paths: ['/tmp'] }),
    terminal('c-fail', { kind: 'failed', reason: 'Search failed: /tmp: no such directory\nsecond line' }),
  ])
  assert.equal(events.length, 1)
  assert.equal(events[0].status, 'error')
  assert.deepEqual(events[0].result, { error: 'Search failed: /tmp: no such directory' })
})

test('a failed call marks its result failed, and needs no completion row', () => {
  const parse = createMuseRecordParser()
  parse(commit('c-fail2', 'search', { pattern: 'x' }))
  parse(terminal('c-fail2', { kind: 'failed', reason: 'Search failed: bad' }))
  const ev = parse(batch('c-fail2', ''))
  assert.equal(ev.type, 'user')
  assert.deepEqual(ev.blocks, [{ type: 'tool_result', id: 'c-fail2', text: '', is_error: true }])
})

test('an edit maps to the Edit triple the diff card draws, keeping its hashes', () => {
  const events = runAll([
    commit('c-edit', 'edit_file', { path: '/w/notes.md', find: 'old line\n', replace: 'new line\n' }),
    terminal('c-edit'),
  ])
  assert.equal(events.length, 1)
  const input = events[0].input
  assert.equal(events[0].tool, 'Edit')
  assert.equal(input.file_path, '/w/notes.md')
  assert.equal(input.old_string, 'old line\n')
  assert.equal(input.new_string, 'new line\n')
  assert.ok(input.edit_operation, 'edit attribution still rides the row')
  assert.ok(!('path' in input) && !('find' in input) && !('replace' in input))
})

test('a read maps its path and says which lines it returned', () => {
  const text = 'Read text file `/w/notes.md`.\n1|first\n2|second\n3|third'
  const events = runAll([
    commit('c-read', 'read_file', { path: '/w/notes.md' }),
    terminal('c-read'),
    batch('c-read', text),
  ])
  assert.equal(events.length, 2)
  assert.equal(events[0].input.file_path, '/w/notes.md')
  assert.ok(!('path' in events[0].input))
  assert.deepEqual(events[1].result, { read: { file: '/w/notes.md', start: 1, end: 3, total: 3 } })
})

test('a paged read says its lines without claiming a total', () => {
  const text = 'Read text file `/w/big.md`.\n(569 line(s) above)\n570|a\n571|b\n(more lines below)'
  const events = runAll([
    commit('c-page', 'read_file', { path: '/w/big.md', offset: 570, limit: 2 }),
    terminal('c-page'),
    batch('c-page', text),
  ])
  assert.equal(events.length, 2)
  assert.deepEqual(events[0].input, { file_path: '/w/big.md', offset: 570, limit: 2 })
  assert.deepEqual(events[1].result, { read: { file: '/w/big.md', start: 570, end: 571 } })
})

test('a skill read draws as the Skill it ran', () => {
  const events = runAll([
    commit('c-skill', 'read_skill', { name: 'bundled:plan' }),
    terminal('c-skill'),
  ])
  assert.equal(events.length, 1)
  assert.equal(events[0].tool, 'Skill')
  assert.deepEqual(events[0].input, { skill: 'bundled:plan' })
})

test('a search normalises its paths to the one place it looked', () => {
  const events = runAll([
    commit('c-grep', 'search', { pattern: 'todo', paths: ['/a', '/b'], output_mode: 'content' }),
    terminal('c-grep'),
  ])
  assert.equal(events.length, 1)
  assert.equal(events[0].input.path, '/a, /b')
  assert.equal(events[0].input.pattern, 'todo')
  assert.ok(!('paths' in events[0].input))
})

test('a turn failure reads as the line where the thread stopped', () => {
  const events = runAll([
    record('runtime.session', {
      kind: 'run',
      event: { kind: 'model_failure_terminal_intent', reason: 'API error 429: quota exhausted' },
    }),
  ])
  assert.equal(events.length, 1)
  assert.equal(events[0].tool, '_text')
  assert.equal(events[0].arg, 'Stopped: API error 429: quota exhausted')
})

test('a reasoning summary reads as its own dim row; deltas and blanks stay out', () => {
  const parse = createMuseRecordParser()
  assert.equal(parse(record('runtime.session', {
    kind: 'run', event: { kind: 'reasoning_summary_delta', text: 'prefix' },
  })), null)
  assert.equal(parse(record('runtime.session', {
    kind: 'run', event: { kind: 'reasoning_committed', text: '' },
  })), null)
  const events = runAll([
    { ...record('runtime.session', {
      kind: 'run', event: { kind: 'reasoning_summary_committed', message_id: 'm1', text: 'Planning the worktree.' },
    }), id: 'rs-1' },
  ])
  assert.equal(events.length, 1)
  assert.equal(events[0].tool, '_reasoning')
  assert.equal(events[0].arg, 'Planning the worktree.')
})

test('serve mode keeps the description and the failure reason like the durable path', () => {
  const parse = createMuseRecordParser()
  const extractor = createActivityExtractor()
  const msg = {
    jsonrpc: '2.0', method: 'item/completed',
    params: { sessionId: 's', item: {
      itemId: 'i9', kind: 'toolCall', status: 'failed',
      recordedAt: '2026-09-23T03:12:19Z',
      tool: 'bash', callId: 'serve-1',
      args: '{"command":"ls","description":"List files"}',
      failureReason: 'No such file or directory (os error 2)',
      visibleOutput: 'tool failed: No such file or directory (os error 2)',
    } },
  }
  const events = []
  for (const rec of mspViewNotificationToParserRecords(msg)) {
    const ev = parse(rec)
    if (ev) events.push(...extractor.extractActivityEvents([ev]))
  }
  assert.equal(events.length, 1)
  assert.equal(events[0].tool, 'Bash')
  assert.deepEqual(events[0].input, { command: 'ls', description: 'List files' })
  assert.equal(events[0].status, 'error')
  assert.deepEqual(events[0].result, { error: 'No such file or directory (os error 2)' })
})

test('both live extractors carry a joined digest onto the row', () => {
  const ev = {
    type: 'assistant', timestamp: '2026-09-13T04:17:56.102Z',
    blocks: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' }, id: 'x1', status: 'completed', correlationId: 'x1', result: { line: 'exit 0' } }],
  }
  const fresh = createActivityExtractor().extractActivityEvents([structuredClone(ev)])
  assert.deepEqual(fresh[0].result, { line: 'exit 0' })
  const legacy = extractLegacy([structuredClone(ev)])
  assert.deepEqual(legacy[0].result, { line: 'exit 0' })
})
