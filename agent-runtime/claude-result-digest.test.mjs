import assert from 'node:assert/strict'
import test from 'node:test'

import { createActivityExtractor, parseSessionRecord } from './jsonl-event-extract.mjs'
import { activityEventMessage } from './activity-send.mjs'
import { diffLineCounts } from '../shared/activity-result.mjs'
import { foldToolCompletions } from '../src/fleet/activity-duplicate.mjs'

// Shapes from Claude's tool_use/tool_result records: Bash's bashEditDiff,
// Read's file range, Edit/Write's structuredPatch and MCP text-block receipts.
// All paths, ids and document contents below are replacements for the source.
function records(name, input, content, toolUseResult, isError = false) {
  return [{
    type: 'assistant', timestamp: '2026-11-10T12:00:00.000Z',
    message: { content: [{ type: 'tool_use', name, input, id: 'call-1' }] },
  }, {
    type: 'user', timestamp: '2026-11-10T12:00:01.000Z', toolUseResult,
    message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content, is_error: isError }] },
  }]
}

function extract(source, split = true) {
  const extractor = createActivityExtractor()
  const parsed = source.map(parseSessionRecord)
  return split
    ? parsed.flatMap(record => extractor.extractActivityEvents([record]))
    : extractor.extractActivityEvents(parsed)
}

function completion(source, split = true) {
  const rows = extract(source, split)
  const completed = rows.filter(row => row.status === 'completed' || row.status === 'error')
  assert.ok(completed.length, 'the tool result resolves its call')
  return completed[0]
}

for (const split of [false, true]) {
  test(`a refused call carries its first error line (${split ? 'later' : 'same'} batch)`, () => {
    const failure = 'PreToolUse:mcp__tlda__report hook error: required skill not read'
    const row = completion(records('mcp__tlda__report', { close: true, summary: 'done' },
      `${failure}\nRead the required skill before retrying.`, undefined, true), split)
    assert.equal(row.status, 'error')
    assert.deepEqual(row.result, { error: failure })
    assert.equal(row.correlationId, 'call-1')
    const wire = activityEventMessage('fleet:writer', row)
    assert.equal(wire.status, 'error')
    assert.deepEqual(wire.result, row.result)
  })
}

test('error text blocks stay separated and empty failures remain failures', () => {
  const blocked = completion(records('Bash', { command: 'false' }, [
    { type: 'text', text: 'Exit code 1' }, { type: 'text', text: 'Command failed' },
  ], undefined, true))
  assert.deepEqual(blocked.result, { error: 'Exit code 1' })
  const empty = completion(records('Bash', { command: 'false' }, [], undefined, true))
  assert.equal(empty.status, 'error')
  assert.deepEqual(empty.result, { error: 'failed' })
})

test('a successful call is not declared failed because its output mentions an error', () => {
  const row = completion(records('Bash', { command: 'rg error log.txt' }, 'error in an older log entry',
    { stdout: 'error in an older log entry', stderr: '', interrupted: false }))
  assert.equal(row.status, 'completed')
  assert.ok(!row.result?.error)
  assert.ok(!row.result?.line, 'raw stdout is not an outcome receipt')
})

const hunks = [{ oldStart: 421, oldLines: 2, newStart: 421, newLines: 3,
  lines: [' context', '-old line', '+new line', '+extra line'],
}, { oldStart: 429, oldLines: 1, newStart: 430, newLines: 1,
  lines: ['-old ending', '+new ending'],
}]

test('script edits retain every file, hunk range and changed line', () => {
  const row = completion(records('Bash', { command: 'python3 edit.py' }, '', {
    stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false,
    bashEditDiff: { files: [
      { filePath: '/project/deck.qmd', hunks },
      { filePath: '/project/notes.md', hunks: [
        { oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+a new note'] },
      ] },
    ], moreFiles: 0 },
  }))
  assert.deepEqual(row.result, { edits: [
    { file: '/project/deck.qmd', diff: '--- /project/deck.qmd\n+++ /project/deck.qmd\n@@ -421,2 +421,3 @@\n context\n-old line\n+new line\n+extra line\n@@ -429,1 +430,1 @@\n-old ending\n+new ending' },
    { file: '/project/notes.md', diff: '--- /project/notes.md\n+++ /project/notes.md\n@@ -0,0 +1,1 @@\n+a new note' },
  ] })
  assert.deepEqual(diffLineCounts(row.result.edits[0].diff), { added: 3, removed: 2 })
  assert.deepEqual(activityEventMessage('fleet:writer', row).result, row.result)
})

for (const name of ['Edit', 'MultiEdit', 'Write']) {
  test(`${name} preserves structured patch line numbers`, () => {
    const input = name === 'MultiEdit'
      ? { file_path: '/project/deck.qmd', edits: [{ old_string: 'old line', new_string: 'new line' }] }
      : name === 'Write'
        ? { file_path: '/project/deck.qmd', content: 'new line' }
        : { file_path: '/project/deck.qmd', old_string: 'old line', new_string: 'new line' }
    const row = completion(records(name, input, 'The file has been updated successfully.', {
      filePath: '/project/deck.qmd', structuredPatch: hunks, userModified: false,
    }))
    assert.equal(row.result.edits.length, 1)
    assert.equal(row.result.edits[0].file, '/project/deck.qmd')
    assert.ok(row.result.edits[0].diff.includes('@@ -429,1 +430,1 @@'))
  })
}

test('a Read reports the inclusive returned range and total file length', () => {
  const row = completion(records('Read', { file_path: '/project/notes.md', offset: 301, limit: 20 },
    '   301→first returned line', { type: 'text', file: {
      filePath: '/project/notes.md', content: 'first returned line', numLines: 20, startLine: 301, totalLines: 2130,
    } }))
  assert.deepEqual(row.result, { read: { file: '/project/notes.md', start: 301, end: 320, total: 2130 } })
})

test('a plain report receipt becomes the outcome line', () => {
  const receipt = [{ type: 'text', text: 'Report accepted.\nTask is closed.' }]
  const row = completion(records('mcp__tlda__report', { close: true, summary: 'done' }, receipt, receipt))
  assert.equal(row.status, 'completed')
  assert.deepEqual(row.result, { line: 'Report accepted.' })
})

test('unavailable Bash diffs do not claim that an edit happened', () => {
  const row = completion(records('Bash', { command: 'pwd' }, '/project', {
    stdout: '/project', stderr: '', interrupted: false,
    bashEditDiff: { files: [], moreFiles: 0, unavailable: true },
  }))
  assert.ok(!row.result?.edits)
})

test('one completion cannot attach its digest to another pending call', () => {
  const source = records('Read', { file_path: '/project/notes.md' }, '1→a line', {
    type: 'text', file: { filePath: '/project/notes.md', numLines: 1, startLine: 1, totalLines: 10 },
  })
  source[0].message.content.push({ type: 'tool_use', id: 'call-2', name: 'Bash', input: { command: 'false' } })
  source.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-2', content: 'Exit code 1', is_error: true }] } })
  const done = extract(source).filter(row => row.status === 'completed' || row.status === 'error')
  assert.deepEqual(done.map(row => [row.id, row.status]), [['call-1', 'completed'], ['call-2', 'error']])
  assert.ok(done[0].result.read)
  assert.deepEqual(done[1].result, { error: 'Exit code 1' })
})

test('deferred pretty results retain their failure and digest when folded into a row', () => {
  const rows = extract(records('mcp__tlda__view', { project: 'example', lines: [1, 20] },
    'View failed: no build\nNo rendered document is available.', undefined, true))
  const pretty = rows.find(row => row.prettyResult)
  assert.equal(pretty.status, 'error')
  assert.deepEqual(pretty.result, { error: 'View failed: no build' })
  const folded = foldToolCompletions(rows.map(row => ({
    from: 'fleet:writer', _activity: true, _toolCallId: row.id,
    _toolStatus: row.status, _toolResult: row.result, _prettyResult: row.prettyResult,
  })))
  assert.equal(folded.length, 1)
  assert.equal(folded[0]._toolStatus, 'error')
  assert.deepEqual(folded[0]._toolResult, pretty.result)
})

test('result digests stay bounded before entering the shared event pipeline', () => {
  const files = Array.from({ length: 25 }, (_, i) => ({ filePath: `/project/file-${i}.txt`, hunks: [
    { oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+' + 'x'.repeat(20000)] },
  ] }))
  const row = completion(records('Bash', { command: 'python3 edit.py' }, 'e'.repeat(500), {
    bashEditDiff: { files, moreFiles: 0 },
  }, true))
  assert.equal(row.status, 'error')
  assert.ok(row.result.error.length <= 300)
  assert.equal(row.result.edits.length, 20)
  assert.ok(row.result.edits.every(edit => edit.diff.length <= 16000))
})

test('authoritative tool_use completions forward a digest from another harness', () => {
  const extractor = createActivityExtractor()
  const digest = { error: 'exit 1' }
  const rows = extractor.extractActivityEvents([{ type: 'assistant', blocks: [{
    type: 'tool_use', id: 'native-call', name: 'Bash', input: { command: 'false' }, status: 'error', result: digest,
  }] }])
  assert.deepEqual(rows[0].result, digest)
})

test('Claude thinking blocks emit _reasoning when non-empty and skip empty or redacted thinking', () => {
  const rows = extract([{
    type: 'assistant',
    timestamp: '2026-11-10T12:00:00.000Z',
    message: {
      content: [
        { type: 'thinking', thinking: '  Let me check the slide heights first.  ' },
        { type: 'thinking', thinking: '   ' },
        { type: 'redacted_thinking', data: 'encrypted' },
        { type: 'text', text: 'Checking slide heights.' },
      ],
    },
  }])
  assert.deepEqual(rows.map(r => [r.tool, r.arg]), [
    ['_reasoning', 'Let me check the slide heights first.'],
    ['_text', 'Checking slide heights.'],
  ])
})
