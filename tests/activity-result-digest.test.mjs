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

import { renderActivityGroup } from '../src/fleet/activity-render.mjs'
import { activityResult } from '../shared/activity-result.mjs'
import { foldToolCompletions } from '../src/fleet/activity-duplicate.mjs'

const CTX = {
  agentLabel: () => 'writer', getNickClass: () => '', getAgents: () => [],
  renderMarkdown: v => v, highlightSyntax: v => v, langFromFilePath: () => '',
}
const render = group => new JSDOM(renderActivityGroup(group, CTX)).window.document

test('a refused call draws as failed, with its reason', () => {
  const doc = render([{ from: 'fleet:w', _toolName: 'mcp__tlda__report', _toolStatus: 'error', _toolInput: { task_id: 'fleet:abcd-123456', close: true, summary: 'done' },
    _toolResult: activityResult({ error: 'PreToolUse:mcp__tlda__report hook error: You must clear this required skill\nmore' }) }])
  assert.ok(doc.querySelector('.tool-line.tool-failed'))
  assert.equal(doc.querySelector('.tool-error').textContent, '✗ PreToolUse:mcp__tlda__report hook error: You must clear this required skill')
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
