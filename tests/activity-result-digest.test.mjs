/**
 * A call's result reaches its card: a failure reads as a failure, an edit made
 * by a script reads as the edit, a read says which lines.
 *
 * From the transcript catalogue of 2026-11-10: tool errors, hook refusals and
 * non-zero exits drew as successes, and the deck writers' python edits, whose
 * diff the harness had already computed, drew as an opaque script.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { formatActivityDuration, renderActivityGroup } from '../src/fleet/activity-render.mjs'
import { activityResult } from '../shared/activity-result.mjs'
import { foldToolCompletions } from '../src/fleet/activity-duplicate.mjs'

const CTX = {
  agentLabel: () => 'writer', getNickClass: () => '', getAgents: () => [],
  renderMarkdown: v => v, highlightSyntax: v => v, langFromFilePath: () => '',
}
const render = group => new JSDOM(renderActivityGroup(group, CTX), { runScripts: 'dangerously' }).window.document

test('a refused call draws as failed, with its reason', () => {
  const doc = render([{ from: 'fleet:w', _toolName: 'mcp__tlda__read_file', _toolStatus: 'error', _toolInput: { path: '/x/a.md' },
    _toolResult: activityResult({ error: 'PreToolUse:mcp__tlda__read_file hook error: You must clear this required skill\nmore' }) }])
  assert.ok(doc.querySelector('.tool-line.tool-failed'))
  assert.equal(doc.querySelector('.tool-error').textContent, '✗ PreToolUse:mcp__tlda__read_file hook error: You must clear this required skill')
})

// A refused report is a task call, so it draws as the approved task-call block
// (2026-11-23): the action says it failed and the reason is in the block.
test('a refused close draws as a failed close, with its reason', () => {
  const doc = render([{ from: 'fleet:w', _toolName: 'mcp__tlda__report', _toolStatus: 'error', _toolInput: { task_id: 'fleet:abcd-123456', close: true, summary: 'done' },
    _toolResult: activityResult({ error: 'PreToolUse:mcp__tlda__report hook error: You must clear this required skill\nmore' }) }])
  assert.equal(doc.querySelector('.task-call-action').textContent, 'Closing failed')
  assert.ok(doc.querySelector('.task-call-card').textContent.includes('PreToolUse:mcp__tlda__report hook error: You must clear this required skill'))
})

test("a script's edit keeps its passive bash preview without overwriting the row header or duplicating a diff card", () => {
  const diff = '--- a/decks/deck.qmd\n+++ b/decks/deck.qmd\n@@ -3,2 +3,2 @@\n-old line\n+new line\n context'
  const command = "python3 - <<'PY'\nfrom pathlib import Path\np = Path('decks/deck.qmd')\np.write_text(p.read_text().replace('old', 'new'))\nPY"
  const doc = render([{ from: 'fleet:w', _toolName: 'Bash', _toolStatus: 'completed', _toolInput: { command },
    _toolResult: activityResult({ edits: [{ file: '/Users/x/decks/deck.qmd', diff }] }) }])
  assert.equal(doc.querySelector('.tool-arg'), null)
  assert.ok(doc.querySelector('pre.code-bash'), 'the bash script card is drawn')
  assert.equal(doc.querySelector('.diff-card'), null, 'no duplicate diff card under Bash')
})

test('a read says which lines it returned', () => {
  const doc = render([{ from: 'fleet:w', _toolName: 'Read', _toolStatus: 'completed', _toolInput: { file_path: '/very/long/scratchpad/path/notes.md' },
    _toolResult: activityResult({ read: { file: '/very/long/scratchpad/path/notes.md', start: 1, end: 800, total: 1524 } }) }])
  assert.equal(doc.querySelector('.tool-arg').textContent, 'read notes.md lines 1–800 of 1524')
})

test("a call's completion brings its digest onto the row its start drew", () => {
  const rows = foldToolCompletions([
    { _activity: true, from: 'fleet:w', _toolName: 'Bash', _toolCallId: 'c1', _toolStatus: 'started', _toolInput: { command: 'false' } },
    { _activity: true, from: 'fleet:w', _toolName: 'Bash', _toolCallId: 'c1', _toolStatus: 'error', _toolInput: { command: 'false' }, _toolResult: { error: 'exit 1' } },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0]._toolResult.error, 'exit 1')
  assert.equal(rows[0]._toolStatus, 'error')
})

test('the digest is bounded', () => {
  const r = activityResult({ error: 'x'.repeat(1000), edits: Array.from({ length: 30 }, (_, i) => ({ file: `f${i}`, diff: 'y'.repeat(20000) })) })
  assert.ok(r.error.length <= 300)
  assert.equal(r.edits.length, 20)
  assert.ok(r.edits[0].diff.length <= 16000)
})

test('formatActivityDuration normalizes ms numbers, strings, and Rust Duration objects into human-readable times', () => {
  assert.equal(formatActivityDuration(420), '420ms')
  assert.equal(formatActivityDuration(5812), '5.8s')
  assert.equal(formatActivityDuration('5812'), '5.8s')
  assert.equal(formatActivityDuration('5.8s'), '5.8s')
  assert.equal(formatActivityDuration({ secs: 5, nanos: 812000000 }), '5.8s')
  assert.equal(formatActivityDuration(42000), '42s')
  assert.equal(formatActivityDuration(605000), '10m5s')
  assert.equal(formatActivityDuration('10m5s'), '10m5s')
  assert.equal(formatActivityDuration(600000), '10m')
  assert.equal(formatActivityDuration(3720000), '1h2m')
  assert.equal(formatActivityDuration({}), '')
  assert.equal(formatActivityDuration(null), '')

  const doc = render([{
    from: 'fleet:w',
    _toolName: 'Read',
    _toolStatus: 'completed',
    _toolDuration: { secs: 5, nanos: 812000000 },
    _toolInput: { file_path: '/w/notes.md' },
  }])
  assert.equal(doc.querySelector('.tool-duration')?.textContent, '5.8s')
  assert.ok(!doc.body.textContent.includes('[object Object]'))
})

test('consecutive _reasoning items coalesce into terminal-talk blocks, inline when short and folded after 3 lines', () => {
  const shortDoc = render([
    { from: 'fleet:w', _toolName: '_reasoning', _toolArg: 'First thought line.' },
    { from: 'fleet:w', _toolName: '_reasoning', _toolArg: 'Second thought line.' },
    { from: 'fleet:w', _toolName: 'Read', _toolStatus: 'completed', _toolInput: { file_path: '/w/notes.md' } },
  ])
  const blocks = shortDoc.querySelectorAll('.activity-reasoning-block')
  assert.equal(blocks.length, 1, 'consecutive reasoning items coalesce into one block')
  assert.equal(blocks[0].classList.contains('activity-reasoning-folded'), false, '2-line reasoning stays inline')
  assert.match(blocks[0].textContent, /First thought line\.\nSecond thought line\./)
  assert.equal(shortDoc.querySelectorAll('.tool-linenum').length, 1, 'reasoning is never a numbered tool call')
  assert.equal(shortDoc.querySelector('.activity-text-block'), null, 'reasoning is never styled as a full-weight assistant reply')

  const longLines = ['Line 1', 'Line 2', 'Line 3', 'Line 4', 'Line 5'].join('\n')
  const longDoc = render([
    { from: 'fleet:w', _toolName: '_reasoning', _toolArg: longLines },
  ])
  const folded = longDoc.querySelector('.activity-reasoning-block.activity-reasoning-folded')
  assert.ok(folded, '5-line reasoning is folded by default')
  assert.equal(folded.querySelector('.reasoning-short')?.textContent, 'Line 1\nLine 2\nLine 3')
  const expand = folded.querySelector('.reasoning-expand')
  assert.match(expand?.textContent || '', /show all \(5 lines\)/)
  expand.click()
  assert.equal(folded.querySelector('.reasoning-full')?.style.display, '')
  assert.match(folded.querySelector('.reasoning-full')?.textContent || '', /Line 5/)
})

test('result.edits renders unified diffs inline on Edit/FileChange rows, and clicking a shortened row reveals the full argument', () => {
  const diffA = '--- a/a.qmd\n+++ b/a.qmd\n@@ -1,1 +1,1 @@\n-old a\n+new a'
  const diffB = '--- a/b.qmd\n+++ b/b.qmd\n@@ -1,1 +1,1 @@\n-old b\n+new b'
  const editDoc = render([{
    from: 'fleet:w',
    _toolName: 'FileChange',
    _toolStatus: 'completed',
    _toolInput: { files: ['/w/a.qmd', '/w/b.qmd'] },
    _toolResult: activityResult({ edits: [{ file: '/w/a.qmd', diff: diffA }, { file: '/w/b.qmd', diff: diffB }] }),
  }])
  assert.equal(editDoc.querySelector('.tool-arg')?.textContent, 'edited a.qmd, b.qmd')
  assert.equal(editDoc.querySelectorAll('.edit-diff-wrap').length, 2, 'both diffs render inline')
  assert.match(editDoc.body.textContent, /new a/)
  assert.match(editDoc.body.textContent, /new b/)

  const longNote = 'A'.repeat(120)
  const clipDoc = render([{
    from: 'fleet:w',
    _toolName: 'mcp__tlda__annotations',
    _toolStatus: 'completed',
    _toolInput: { project: 'nsw-precision-nov05', note: longNote },
  }])
  const line = clipDoc.querySelector('.tool-line')
  const argEl = clipDoc.querySelector('.tool-arg')
  assert.ok(argEl.textContent.includes('…'), 'shortened initially')
  line.click()
  assert.ok(argEl.textContent.includes(longNote), 'clicking the shortened row reveals the full argument')
  assert.ok(!argEl.textContent.includes('…'))
})
