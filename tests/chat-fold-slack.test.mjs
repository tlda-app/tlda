// Content only a line or two past a fold height is shown whole (Skip, chat#10951649).
import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { foldsPast, FOLD_SLACK_LINES } from '../shared/chat-fold.mjs'
import { renderTaskCallCard } from '../src/fleet/activity-render.mjs'

test('a fold height is exceeded only past its slack', () => {
  assert.equal(FOLD_SLACK_LINES, 2)
  assert.equal(foldsPast(12, 10), false)
  assert.equal(foldsPast(13, 10), true)
  assert.equal(foldsPast(500, 0), false, 'a height of 0 never folds')
})

const card = lines => {
  const call = { kind: 'delegate', toolName: 'delegate', status: 'completed', input: { agent: 'a' }, result: '', body: Array.from({ length: lines }, (_, i) => `Line ${i + 1}`).join('\n') }
  const doc = new JSDOM(`<body>${renderTaskCallCard(call, {})}</body>`).window.document
  return Boolean(doc.querySelector('.code-collapsed'))
}

test('a task card one or two lines past its 12-line fold is shown whole', () => {
  assert.equal(card(13), false)
  assert.equal(card(14), false)
  assert.equal(card(15), true)
})
