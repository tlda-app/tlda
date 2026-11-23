/**
 * File tools lead with the file, a task-append draws its message, extractor
 * hashes stay out of the argument views, and only the fleet's own searches
 * draw as fleet searches. From the 2026-11-10 transcript catalogue.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { renderActivityGroup } from '../src/fleet/activity-render.mjs'

const CTX = { agentLabel: () => 'w', getNickClass: () => '', getAgents: () => [], renderMarkdown: v => v, highlightSyntax: v => v, langFromFilePath: () => '' }
const render = item => new JSDOM(renderActivityGroup([{ from: 'fleet:w', _toolStatus: 'completed', ...item }], CTX)).window.document

test('a Read of a long scratchpad path leads with the file name and its lines', () => {
  const doc = render({ _toolName: 'Read', _toolInput: { file_path: '/private/tmp/claude-501/-Users-skip-work-teaching/9cb7409b-92d6-4413/scratchpad/nsw-precision-nov05.qmd', offset: 801, limit: 200 } })
  assert.equal(doc.querySelector('.tool-arg').textContent, 'read nsw-precision-nov05.qmd lines 801–1000')
})

test("an Edit leads with the file, and its edit_operation hashes are in no argument view", () => {
  const doc = render({ _toolName: 'Edit', _toolInput: { file_path: '/x/decks/deck.qmd', old_string: 'a', new_string: 'b', edit_operation: { operation_id: 'op-1', changes: ['sha256:abc'] } } })
  assert.equal(doc.querySelector('.tool-arg').textContent, 'edited deck.qmd')
  assert.ok(!doc.body.textContent.includes('sha256:abc'))
})

// Approved 2026-11-23 4:10 AM: a task-append is one block -- what happened, the
// task, its owner, then the message -- instead of "appended to task <id>".
test("a task-append draws one block that says what happened and carries its message", () => {
  const message = 'Checked slide 4 against the outline; the fragment order now matches.\n\nTwo items remain.'
  const doc = render({ _toolName: 'mcp__tlda__task-append', _toolInput: { task_id: 'fleet:abcd-123456', message } })
  const card = doc.querySelector('.task-call-card')
  assert.equal(card.querySelector('.task-call-action').textContent, 'Added to')
  assert.equal(card.querySelector('.pretty-msg-body').textContent, message)
  assert.equal(doc.querySelector('.tool-arg'), null, 'no separate act line')
})

test("a web search is not drawn as a fleet chat search", () => {
  const doc = render({ _toolName: 'web_search', _toolInput: { query: 'quarto revealjs fragments' } })
  assert.equal(doc.querySelector('[data-semantic-operation]'), null)
  const fleet = render({ _toolName: 'mcp__tlda__search', _toolInput: { query: 'from:skip' } })
  assert.ok(fleet.querySelector('[data-semantic-operation]'))
})
