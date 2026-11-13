import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCodexRecord } from './codex-activity.mjs'
import { createActivityExtractor } from './jsonl-event-extract.mjs'
import { activityEventMessage } from './activity-send.mjs'
import { normalizeDaemonActivityEvent } from '../server/lib/daemon-activity-ingest.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { foldToolCompletions } from '../src/fleet/activity-duplicate.mjs'
import { renderActivityGroup, resultActLine } from '../src/fleet/activity-render.mjs'
import { JSDOM } from 'jsdom'

// Redacted shapes from Codex 0.164 rollouts: CommandExecution and array
// outputs (Nov 10); multi-file FileChange and child agent_message (Nov 8).
// Completion IDs belong to inner calls, not to their enclosing exec script.
const timestamp = '2026-11-10T09:44:47.469Z'
const exec = (input, call_id = 'call_outer') => ({ timestamp, type: 'response_item',
  payload: { type: 'custom_tool_call', name: 'exec', input, call_id } })
const item = value => ({ timestamp, type: 'event_msg', payload: {
  type: 'item_completed', thread_id: 'thread-1', turn_id: 'turn-1', item: value,
  started_at_ms: 1794303887363, completed_at_ms: 1794303887469,
} })
const command = (cmd, overrides = {}) => item({ type: 'CommandExecution',
  id: 'exec-inner', process_id: '79065', command: ['/bin/zsh', '-lc', cmd],
  cwd: 'file:///work/project', parsed_cmd: [{ type: 'unknown', cmd }],
  source: 'unified_exec_startup', status: 'completed', aggregated_output: 'one\n',
  exit_code: 0, duration: { secs: 0, nanos: 95757500 }, ...overrides,
})
const output = (call_id = 'call_outer') => ({ timestamp, type: 'response_item', payload: {
  type: 'custom_tool_call_output', call_id, output: [
    { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
    { type: 'input_text', text: 'printed output' },
  ],
} })
function replay(records) {
  const extractor = createActivityExtractor()
  return records.flatMap(record => {
    const parsed = parseCodexRecord(record)
    return parsed ? extractor.extractActivityEvents([parsed]) : []
  })
}
function rows(events) {
  return foldToolCompletions(events.map((event, index) => {
    const wire = activityEventMessage('fleet:example', event)
    const stored = normalizeDaemonActivityEvent(wire)
    return convertChatEvent({ id: index + 1, type: 'activity', from: 'fleet:example',
      text: stored.text, timestamp: stored.timestamp, metadata: stored.metadata })
  }))
}
function draw(events) {
  return new JSDOM(renderActivityGroup(rows(events), {
    agentLabel: () => 'codex', getNickClass: () => '', getAgents: () => [],
    renderMarkdown: v => v, highlightSyntax: v => v, langFromFilePath: () => '',
  })).window.document
}

test('failed CommandExecution updates its original call once, with exit and reason', () => {
  const events = replay([
    exec('text(await tools.exec_command({cmd: "echo one", workdir: "/work/project"}));'),
    command('echo one', { status: 'failed', exit_code: 71,
      aggregated_output: 'sandbox-exec: sandbox_apply: Operation not permitted\n' }),
    output(),
  ])
  const folded = rows(events)
  assert.equal(folded.length, 1)
  assert.equal(folded[0]._toolStatus, 'error')
  assert.equal(folded[0]._toolResult.error, 'exit 71: sandbox-exec: sandbox_apply: Operation not permitted')
  const doc = draw(events)
  assert.equal(doc.querySelectorAll('.tool-line').length, 1)
  assert.match(doc.querySelector('.tool-error').textContent, /exit 71: sandbox-exec/)
})

test('parallel command completions correlate by command, not completion order', () => {
  const events = replay([
    exec('await Promise.all([tools.exec_command({cmd:"echo one"}), tools.exec_command({cmd:"false"})]);'),
    command('false', { id: 'exec-second', status: 'failed', exit_code: 1, aggregated_output: '' }),
    command('echo one'), output(),
  ])
  const folded = rows(events)
  assert.equal(folded.length, 2)
  assert.equal(folded[0]._toolStatus, 'completed')
  assert.equal(folded[0]._toolResult.line, 'exit 0: one')
  assert.equal(folded[1]._toolStatus, 'error')
  assert.equal(folded[1]._toolResult.error, 'exit 1')
})

test('the wrapper returning is not a native command completion', () => {
  const events = replay([
    exec('text(await tools.exec_command({cmd:"sleep 600"}));'),
    output(),
  ])
  assert.equal(events.length, 1)
  assert.equal(events[0].status, 'started')
  assert.equal(events[0].result, undefined)
})

test('completion from another session never matches an identical command', () => {
  const extractor = createActivityExtractor()
  const read = (record, scope) => extractor.extractActivityEvents([parseCodexRecord(record)], { correlationScope: scope })
  read(exec('await tools.exec_command({cmd:"echo one"})'), 'session-a')
  const completed = read(command('echo one'), 'session-b')
  assert.equal(completed[0].id, 'exec-inner')
})

test('a dynamic call still yields its actual command and failure', () => {
  const events = replay([
    exec('const task = load("command"); text(await tools.exec_command(task));'),
    command('false', { status: 'failed', exit_code: 1, aggregated_output: 'failed to open\n' }),
    output(),
  ])
  const actual = events.find(e => e.result?.error)
  assert.equal(rows(events).length, 1)
  assert.equal(actual.input.command, 'false')
  assert.equal(actual.result.error, 'exit 1: failed to open')
})

test('read metadata uses observed output without reading the current filesystem', () => {
  const events = replay([command('cat missing-now.md', { parsed_cmd: [
    { type: 'read', cmd: 'cat missing-now.md', name: 'missing-now.md', path: 'missing-now.md' },
  ], aggregated_output: 'first\nlast\n' })])
  assert.deepEqual(events[0].result.read, { file: 'missing-now.md', start: 1, end: 2, total: 2 })
  assert.equal(resultActLine(events[0].result), 'read missing-now.md lines 1–2 of 2')
  const range = replay([command("sed -n '20,30p' missing-now.md", { parsed_cmd: [
    { type: 'read', cmd: "sed -n '20,30p' missing-now.md", name: 'missing-now.md', path: 'missing-now.md' },
  ], aggregated_output: 'line twenty\nline twenty-one\n' })])[0]
  assert.deepEqual(range.result.read, { file: 'missing-now.md', start: 20, end: 21 })
})

test('a patch string literal has a file and diff before its completion', () => {
  const patch = '*** Begin Patch\n*** Update File: /work/project/a.mjs\n@@\n-old\n+new\n*** End Patch'
  const parsed = parseCodexRecord(exec(`text(await tools.apply_patch(${JSON.stringify(patch)}));`))
  assert.equal(parsed.blocks[0].input.file_path, '/work/project/a.mjs')
  assert.match(parsed.blocks[0].input.diff, /\+new/)
})

test('multi-file FileChange completes one patch row with all actual diffs', () => {
  const patch = '*** Begin Patch\n*** Update File: /work/project/a.mjs\n@@\n-old\n+new\n*** Update File: /work/project/b.mjs\n@@\n-before\n+after\n*** End Patch'
  const changes = {
    '/work/project/a.mjs': { type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new\n', move_path: null },
    '/work/project/b.mjs': { type: 'update', unified_diff: '@@ -1 +1 @@\n-before\n+after\n', move_path: null },
  }
  const events = replay([
    exec(`text(await tools.apply_patch(${JSON.stringify(patch)}));`),
    item({ type: 'FileChange', id: 'exec-patch', changes, status: 'completed',
      stdout: 'Success. Updated the following files:\nM /work/project/a.mjs\nM /work/project/b.mjs\n', stderr: '' }),
    output(),
  ])
  const folded = rows(events)
  assert.equal(folded.length, 1)
  assert.deepEqual(folded[0]._toolResult.edits, Object.entries(changes).map(([file, change]) => ({ file, diff: change.unified_diff })))
  assert.match(draw(events).body.textContent, /edited a\.mjs/)
  assert.match(draw(events).body.textContent, /b\.mjs\+1 −1[\s\S]*before[\s\S]*after/)
  assert.match(draw(events).body.textContent, /Success\. Updated the following files:/)
})

test('plain-text Codex reasoning emits _reasoning while encrypted-only reasoning stays silent', () => {
  const plain = parseCodexRecord({
    timestamp,
    type: 'response_item',
    payload: {
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: 'Checking slide layout bounds.' }],
      content: null,
      encrypted_content: 'gAAAAAB...',
    },
  })
  assert.equal(plain?.type, 'assistant')
  const events = createActivityExtractor().extractActivityEvents([plain])
  assert.equal(events.length, 1)
  assert.equal(events[0].tool, '_reasoning')
  assert.equal(events[0].arg, 'Checking slide layout bounds.')

  const encryptedOnly = parseCodexRecord({
    timestamp,
    type: 'response_item',
    payload: { type: 'reasoning', summary: [], content: null, encrypted_content: 'gAAAAAB...' },
  })
  assert.equal(encryptedOnly, null)
})

test('failed MCP item carries its result text as the failure, never a second success', () => {
  const events = replay([item({ type: 'McpToolCall', id: 'exec-mcp', server: 'tlda', tool: 'report',
    arguments: { close: false }, status: 'failed', result: { content: [
      { type: 'text', text: 'Required skill is unread.\nRead the named skill.' },
    ], isError: true }, duration: { secs: 0, nanos: 755129959 } })])
  assert.equal(events.length, 1)
  assert.equal(events[0].status, 'error')
  assert.equal(events[0].result.error, 'Required skill is unread.')
})

test('child FINAL_ANSWER becomes readable parent activity, not human chat', () => {
  const parsed = parseCodexRecord({ timestamp, type: 'response_item', payload: {
    type: 'agent_message', id: 'amsg_child', author: '/root/reader', recipient: '/root',
    content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/reader\nPayload:\nThe read found two gaps.\nBoth need a repair.' }],
  } })
  assert.equal(parsed?.type, 'assistant')
  const events = createActivityExtractor().extractActivityEvents([parsed])
  assert.equal(events[0].tool, '_text')
  assert.match(events[0].arg, /The read found two gaps\.\nBoth need a repair\./)
})

test('schema lookup and hosted tlda reads are noise, while a real command remains', () => {
  assert.deepEqual(replay([exec('text(ALL_TOOLS.filter(t => /inbox/.test(t.name)));')]), [])
  for (const tool of ['tlda.inbox', 'tlda_thread', 'tlda.ref', 'tlda.documents']) {
    assert.deepEqual(replay([item({ type: 'McpToolCall', id: 'exec-read', server: 'codex_apps', tool,
      arguments: {}, status: 'completed', result: { content: [{ type: 'text', text: 'read state' }] } })]), [])
  }
  assert.equal(replay([exec('text(ALL_TOOLS); await tools.exec_command({cmd:"echo one"})')])[0].tool, 'Bash')
})

test('array-shaped output retains its text', () => {
  assert.match(parseCodexRecord(output()).blocks[0].text, /printed output/)
})
