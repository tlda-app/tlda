/**
 * A long call is one line until opened.
 *
 * Skip, 2026-11-10 (chat#10307688): a Bash heredoc writing a brief was dumped
 * whole into prec-scribe's activity card, 32 lines. The card says what the call
 * did in one line; the text is behind a click, and copy still hands over the
 * command as it ran.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { renderActivityGroup } from '../src/fleet/activity-render.mjs'

const CTX = {
  agentLabel: () => 'prec-scribe', getNickClass: () => '', getAgents: () => [],
  renderMarkdown: value => value, highlightSyntax: value => value, langFromFilePath: () => '',
}
const render = group => new JSDOM(renderActivityGroup(group, CTX)).window.document
const body = Array.from({ length: 32 }, (_, i) => `line ${i + 1}`).join('\n')

test('a heredoc that writes a file is one line naming the file and its length', () => {
  const command = `cat > nsw-calc-redesign-brief.md <<'EOF'\n${body}\nEOF\necho ok`
  const doc = render([{ from: 'fleet:scribe', _toolName: 'Bash', _toolInput: { command }, _toolStatus: 'completed' }])
  const card = doc.querySelector('.code-card')
  assert.equal(card.querySelector('.tool-detail').textContent, 'wrote nsw-calc-redesign-brief.md, 32 lines')
  assert.equal(card.querySelector('.fold-body').getAttribute('style'), 'display:none', 'the text is behind a click')
  assert.ok(card.querySelector('.fold-body').textContent.includes('line 32'), 'and all of it is there when opened')
})

test('an appending heredoc says appended', () => {
  const command = `cat >> brief.md <<'EOF'\n${body}\nEOF`
  const doc = render([{ from: 'fleet:scribe', _toolName: 'Bash', _toolInput: { command }, _toolStatus: 'completed' }])
  assert.equal(doc.querySelector('.code-card .tool-detail').textContent, 'appended to brief.md, 32 lines')
})

test('any other long command is its first line and its length', () => {
  const command = `python3 - <<'PY'\nimport json\nprint(1)\nprint(2)\nPY`
  const doc = render([{ from: 'fleet:scribe', _toolName: 'Bash', _toolInput: { command }, _toolStatus: 'completed' }])
  assert.equal(doc.querySelector('.code-card .tool-detail').textContent, "python3 - <<'PY' … 5 lines")
})

test('a long Write is one line naming the file', () => {
  const doc = render([{ from: 'fleet:scribe', _toolName: 'Write', _toolInput: { file_path: '/tmp/x.md', content: body }, _toolStatus: 'completed' }])
  assert.equal(doc.querySelector('.code-card .tool-detail').textContent, 'wrote /tmp/x.md, 32 lines')
})

test('a one-line command is unchanged', () => {
  const doc = render([{ from: 'fleet:scribe', _toolName: 'Bash', _toolInput: { command: 'git status' }, _toolStatus: 'completed' }])
  assert.equal(doc.querySelector('.code-card .fold-body'), null)
})
