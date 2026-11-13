import assert from 'node:assert/strict'
import test from 'node:test'

import { createActivityExtractor, PENDING_TOOLS_MAX } from './jsonl-event-extract.mjs'
import { parseCodexRecord } from './codex-activity.mjs'

function toolUse(name, input, id = 'call-1') {
  return { type: 'assistant', timestamp: '2026-09-27T10:00:00.000Z', blocks: [{ type: 'tool_use', name, input, id }] }
}

function argOf(name, input) {
  const extractor = createActivityExtractor()
  const rows = extractor.extractActivityEvents([toolUse(name, input)])
  assert.equal(rows.length, 1)
  return rows[0].arg
}

// Pane shows `Read skill read-to-the-end`; the feed row was empty.
test('read_skill arg is the skill name', () => {
  assert.equal(argOf('read_skill', { name: 'read-to-the-end' }), 'read-to-the-end')
})

// Pane renders the full todo list; the feed row carries done/total plus the
// item in progress, the most the one-line row can honestly hold.
test('write_todos arg summarizes progress and the item in progress', () => {
  assert.equal(argOf('write_todos', { todos: [
    { status: 'completed', text: 'Batch 1: land main' },
    { status: 'in_progress', text: 'Batch 2: mailbox-poll op' },
    { status: 'pending', text: 'Batch 2: land and report' },
  ] }), '1/3: Batch 2: mailbox-poll op')
})

test('write_todos arg without an item in progress is just the count', () => {
  assert.equal(argOf('write_todos', { todos: [
    { status: 'completed', text: 'Batch 1: land main' },
    { status: 'completed', text: 'Batch 2: mailbox-poll op' },
  ] }), '2/2 todos')
})

test('write_todos arg tolerates malformed todo lists', () => {
  assert.equal(argOf('write_todos', {}), '')
  assert.equal(argOf('write_todos', { todos: 'not-a-list' }), '')
})

test('write_todos arg renders a cleared list as a count', () => {
  assert.equal(argOf('write_todos', { todos: [] }), '0/0 todos')
})

// bash_input normalizes to {session, action}; the pane names the poll while
// the feed row was empty.
test('bash_input wait poll arg is the action', () => {
  assert.equal(argOf('BashOutput', { session: 'sh-1', action: 'wait for output' }), 'wait for output')
})

test('bash_input stop arg names the action', () => {
  assert.equal(argOf('BashOutput', { session: 'sh-1', action: 'stop' }), 'stop')
})

// tlda/roster takes {filter, limit}; the feed row was empty.
test('roster arg is the filter', () => {
  assert.equal(argOf('tlda/roster', { filter: 'awake', limit: 50 }), 'awake')
})

// New fallbacks sit late in the chain: established keys keep winning.
test('established arg keys still win over the new fallbacks', () => {
  assert.equal(argOf('Bash', { command: 'ls', action: 'wait for output' }), 'ls')
  assert.equal(argOf('read_skill', { description: 'x', name: 'read-to-the-end' }), 'x')
})

test('newest-first Codex completion lookup matches the latest identical inner exec_command over an earlier orphan', () => {
  const extractor = createActivityExtractor()
  const ts = '2026-11-10T09:44:47.469Z'
  const scope = 'session-1'

  // Earlier exec mentions two commands, but only the first runs before the script exits.
  const firstExec = parseCodexRecord({
    timestamp: ts,
    type: 'response_item',
    payload: {
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'call_old',
      input: 'await tools.exec_command({cmd: "echo one"}); await tools.exec_command({cmd: "echo two"});',
    },
  })
  extractor.extractActivityEvents([firstExec], { correlationScope: scope })

  // Later exec runs the second command for real; its item_completed must correlate to call_new, not call_old#1.
  const secondExec = parseCodexRecord({
    timestamp: ts,
    type: 'response_item',
    payload: {
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'call_new',
      input: 'await tools.exec_command({cmd: "echo two"});',
    },
  })
  extractor.extractActivityEvents([secondExec], { correlationScope: scope })

  const completed = parseCodexRecord({
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      item: {
        type: 'CommandExecution',
        id: 'exec-inner-two',
        command: ['/bin/zsh', '-lc', 'echo two'],
        cwd: 'file:///work/project',
        status: 'completed',
        aggregated_output: 'two\n',
        exit_code: 0,
      },
    },
  })
  const rows = extractor.extractActivityEvents([completed], { correlationScope: scope })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'call_new')
  assert.equal(rows[0].correlationId, 'call_new')
})

test('pendingTools evicts oldest-first past PENDING_TOOLS_MAX and drops un-yielded inner calls when the wrapper errors', () => {
  const extractor = createActivityExtractor({ maxPendingTools: 3 })
  assert.equal(PENDING_TOOLS_MAX, 2000)
  for (let i = 1; i <= 5; i++) {
    extractor.extractActivityEvents([toolUse('Bash', { command: `echo ${i}` }, `call-${i}`)])
  }
  assert.equal(extractor.pendingToolsCount(), 3)

  // call-1 and call-2 were evicted; call-3 still resolves when its tool_result arrives.
  const evicted = extractor.extractActivityEvents([{
    type: 'user',
    timestamp: '2026-09-27T10:00:01.000Z',
    blocks: [{ type: 'tool_result', id: 'call-1', text: 'done', is_error: false }],
  }])
  assert.equal(evicted.length, 0)

  const retained = extractor.extractActivityEvents([{
    type: 'user',
    timestamp: '2026-09-27T10:00:02.000Z',
    blocks: [{ type: 'tool_result', id: 'call-3', text: 'done', is_error: false }],
  }])
  assert.equal(retained.length, 1)
  assert.equal(retained[0].id, 'call-3')
  assert.equal(extractor.pendingToolsCount(), 2)

  // An errored outer exec wrapper drops its un-yielded completionExpected children immediately.
  const codexExtractor = createActivityExtractor()
  const execCall = parseCodexRecord({
    timestamp: '2026-11-10T09:44:47.469Z',
    type: 'response_item',
    payload: {
      type: 'custom_tool_call',
      name: 'exec',
      call_id: 'call_err_outer',
      input: 'await tools.exec_command({cmd: "echo never-ran"});',
    },
  })
  codexExtractor.extractActivityEvents([execCall])
  assert.equal(codexExtractor.pendingToolsCount(), 1)
  const failedWrapper = parseCodexRecord({
    timestamp: '2026-11-10T09:44:48.000Z',
    type: 'response_item',
    payload: {
      type: 'custom_tool_call_output',
      call_id: 'call_err_outer',
      output: 'Error: ReferenceError: x is not defined',
    },
  })
  codexExtractor.extractActivityEvents([failedWrapper])
  assert.equal(codexExtractor.pendingToolsCount(), 0)
})
