import assert from 'node:assert/strict'
import test from 'node:test'

import { createMuseRecordParser, museLoginMarkerFromRecord } from './muse-activity.mjs'
import { createActivityExtractor } from './jsonl-event-extract.mjs'

function record(payloadType, payload, recordedAt = 1789273076102828) {
  return { id: 'record-id', recorded_at: recordedAt, payload_type: payloadType, payload }
}

test('a tool call ingests one row: started records are dropped, the terminal carries the outcome', () => {
  const parse = createMuseRecordParser()
  assert.equal(parse(record('runtime.session', {
    kind: 'run',
    event: {
      kind: 'assistant_tool_calls_committed',
      tool_calls: [{ call_id: 'call-1', name: 'read_file', args: '{"path":"AGENTS.md"}' }],
    },
  })), null)

  assert.equal(parse(record('tool_batch.effect.started', {
    record: { kind: 'started', call_id: 'call-1', tool_name: 'read_file' },
  })), null)

  const completed = parse(record('tool_batch.effect.terminal', {
    record: { kind: 'terminal', call_id: 'call-1', outcome: { kind: 'completed' } },
  }))
  assert.deepEqual(completed.blocks[0], {
    type: 'tool_use',
    name: 'Read',
    input: { file_path: 'AGENTS.md' },
    id: 'call-1',
    status: 'completed',
    correlationId: 'call-1',
  })
})

test('commit, started, terminal, and result batch extract to exactly one activity event', () => {
  const parse = createMuseRecordParser()
  const extractor = createActivityExtractor()
  const records = [
    record('runtime.session', {
      kind: 'run',
      event: {
        kind: 'assistant_tool_calls_committed',
        tool_calls: [{ call_id: 'call-chain', name: 'read_file', args: '{"path":"AGENTS.md"}' }],
      },
    }),
    record('tool_batch.effect.started', {
      record: { kind: 'started', call_id: 'call-chain', tool_name: 'read_file' },
    }),
    record('tool_batch.effect.terminal', {
      record: { kind: 'terminal', call_id: 'call-chain', outcome: { kind: 'completed' } },
    }),
    record('runtime.session', {
      kind: 'run',
      event: {
        kind: 'tool_result_batch_committed',
        results: [{ tool_call_id: 'call-chain', tool_call_index: 0, text: 'file contents here' }],
      },
    }),
  ]
  const events = []
  for (const rec of records) {
    const ev = parse(rec)
    if (ev) events.push(...extractor.extractActivityEvents([ev]))
  }
  assert.equal(events.length, 1)
  assert.equal(events[0].tool, 'Read')
  assert.equal(events[0].status, 'completed')
  assert.equal(events[0].correlationId, 'call-chain')
})

test('the shared Muse record vocabulary parses in both observed versions', () => {
  for (const version of ['1.1.1', '1.2.1']) {
    const parse = createMuseRecordParser()
    const user = parse(record('runtime.user_intent.accepted', {
      refill_blocks: [{ kind: 'text', text: `prompt from ${version}` }],
    }))
    assert.equal(user.blocks[0].text, `prompt from ${version}`)
    const assistant = parse(record('runtime.session', {
      kind: 'run',
      event: { kind: 'assistant_message_committed', text: `answer from ${version}` },
    }))
    assert.equal(assistant.blocks[0].text, `answer from ${version}`)
  }
})

test('a failed terminal record emits an error update', () => {
  const parse = createMuseRecordParser()
  const failed = parse(record('tool_batch.effect.terminal', {
    record: { call_id: 'call-failed', tool_name: 'bash', outcome: { kind: 'failed', reason: 'bad command' } },
  }))
  assert.equal(failed.blocks[0].name, 'Bash')
  assert.equal(failed.blocks[0].status, 'error')
})

test('an unpaired terminal record is not mislabeled as an unknown tool', () => {
  const parse = createMuseRecordParser()
  assert.equal(parse(record('tool_batch.effect.terminal', {
    record: { call_id: 'pre-restart-call', outcome: { kind: 'completed' } },
  })), null)
})

test('result batches emit tool_result blocks keyed by call id', () => {
  const parse = createMuseRecordParser()
  const out = parse(record('runtime.session', {
    kind: 'run',
    event: {
      kind: 'tool_result_batch_committed',
      results: [
        { tool_call_id: 'call-9', tool_call_index: 0, text: 'file contents here' },
        { tool_call_index: 1, text: 'orphan without id' },
      ],
    },
  }))
  assert.equal(out.type, 'user')
  assert.deepEqual(out.blocks, [
    { type: 'tool_result', id: 'call-9', text: 'file contents here', is_error: false },
  ])
})

test('a todo snapshot emits the completed write_todos call', () => {
  const parse = createMuseRecordParser()
  const out = parse(record('runtime.session', {
    kind: 'run',
    event: {
      kind: 'todo_snapshot_updated',
      revision: 3,
      source_tool: 'write_todos',
      items: [
        { text: 'Batch 1: land main', status: 'completed' },
        { text: 'Batch 2: mailbox-poll op', status: 'in_progress' },
      ],
    },
  }))
  assert.equal(out.type, 'assistant')
  assert.deepEqual(out.blocks, [{
    type: 'tool_use',
    name: 'write_todos',
    input: { todos: [
      { text: 'Batch 1: land main', status: 'completed' },
      { text: 'Batch 2: mailbox-poll op', status: 'in_progress' },
    ] },
    id: 'todos:3',
    status: 'completed',
    correlationId: 'todos:3',
  }])
})

test('a backgrounded execution emits a Backgrounded row with the tool description', () => {
  const parse = createMuseRecordParser()
  assert.equal(parse(record('runtime.session', {
    kind: 'run',
    event: {
      kind: 'assistant_tool_calls_committed',
      tool_calls: [{ call_id: 'call-bg', name: 'bash', args: '{"command":"node /tmp/send-report.mjs","description":"Send task report and close"}' }],
    },
  })), null)
  assert.equal(parse(record('tool_batch.effect.started', {
    record: { kind: 'started', call_id: 'call-bg', tool_name: 'bash', task_id: 'task-1' },
  })), null)
  const bg = parse(record('runtime.session', {
    kind: 'run',
    event: { kind: 'task_backgrounded', task_id: 'task-1' },
  }))
  assert.deepEqual(bg.blocks, [{
    type: 'tool_use',
    name: 'Backgrounded',
    input: { description: 'Send task report and close' },
    id: 'bg:task-1',
    status: 'completed',
    correlationId: 'bg:task-1',
  }])
})

test('a backgrounded execution emits a Finished row when its task ends', () => {
  const parse = createMuseRecordParser()
  parse(record('runtime.session', {
    kind: 'run',
    event: {
      kind: 'assistant_tool_calls_committed',
      tool_calls: [{ call_id: 'call-bg', name: 'bash', args: '{"command":"node /tmp/send-report.mjs","description":"Send task report and close"}' }],
    },
  }))
  parse(record('tool_batch.effect.started', {
    record: { kind: 'started', call_id: 'call-bg', tool_name: 'bash', task_id: 'task-1' },
  }))
  parse(record('runtime.session', { kind: 'run', event: { kind: 'task_backgrounded', task_id: 'task-1' } }))
  const fin = parse(record('runtime.session', { kind: 'task', event: { kind: 'cancelled', task_id: 'task-1' } }))
  assert.equal(fin.blocks[0].name, 'Finished')
  assert.equal(fin.blocks[0].input.description, 'Send task report and close')
  assert.equal(fin.blocks[0].status, 'completed')
})

test('a foreground task completing emits nothing: no doubling of tool rows', () => {
  const parse = createMuseRecordParser()
  parse(record('runtime.session', {
    kind: 'run',
    event: {
      kind: 'assistant_tool_calls_committed',
      tool_calls: [{ call_id: 'call-fg', name: 'bash', args: '{"command":"ls"}' }],
    },
  }))
  parse(record('tool_batch.effect.started', {
    record: { kind: 'started', call_id: 'call-fg', tool_name: 'bash', task_id: 'task-2' },
  }))
  assert.equal(parse(record('runtime.session', { kind: 'task', event: { kind: 'completed', task_id: 'task-2' } })), null)
})

test('a backgrounded poll names the Backgrounded row from its action', () => {
  const parse = createMuseRecordParser()
  parse(record('runtime.session', {
    kind: 'run',
    event: {
      kind: 'assistant_tool_calls_committed',
      tool_calls: [{ call_id: 'call-poll', name: 'bash_input', args: '{"session_id":"sh-1"}' }],
    },
  }))
  parse(record('tool_batch.effect.started', {
    record: { kind: 'started', call_id: 'call-poll', tool_name: 'bash_input', task_id: 'task-4' },
  }))
  const bg = parse(record('runtime.session', { kind: 'run', event: { kind: 'task_backgrounded', task_id: 'task-4' } }))
  assert.equal(bg.blocks[0].input.description, 'wait for output')
})

test('a linked display label names the Backgrounded row', () => {
  const parse = createMuseRecordParser()
  parse(record('runtime.session', {
    kind: 'run',
    event: { kind: 'task_stream_linked', task_id: 'task-3', execution_mode: 'background', display: { label: 'skill-reminder reminder', role: 'reminder' } },
  }))
  const bg = parse(record('runtime.session', { kind: 'run', event: { kind: 'task_backgrounded', task_id: 'task-3' } }))
  assert.equal(bg.blocks[0].input.description, 'skill-reminder reminder')
})

test('historical ownership requires a committed Muse login result', () => {
  const marker = 'TLDA_LOGIN_MARKER {"type":"tlda-login-marker","version":1,"fleet_id":"fleet:historical","harness_kind":"muse"}'
  assert.equal(museLoginMarkerFromRecord(record('runtime.user_intent.accepted', {
    refill_blocks: [{ kind: 'text', text: marker }],
  })), null)
  assert.equal(museLoginMarkerFromRecord(record('runtime.session', {
    kind: 'run',
    event: { kind: 'assistant_message_committed', text: marker },
  })), null)
  assert.equal(museLoginMarkerFromRecord(record('runtime.session', {
    kind: 'run',
    event: { kind: 'tool_result_batch_committed', results: [{ text: marker }] },
  }))?.fleet_id, 'fleet:historical')
})
