// Content only a line or two past a fold height is shown whole (Skip, chat#10951649).
import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { foldsPast, foldsPastText, FOLD_SLACK_LINES } from '../shared/chat-fold.mjs'
import { renderActivityGroup, renderTaskCallCard } from '../src/fleet/activity-render.mjs'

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
  assert.equal(card(15), false, 'a fifth of 12 rounds up to 3 lines of slack')
  assert.equal(card(16), true)
})

// Skip, chat#11044266: Gemini agents' thinking was "always getting folded with like one
// line to unfold". Thinking rows kept their own 3-line / 240-character fold with no
// slack; they ask the shared fold now.
const CTX = { agentLabel: id => id, getNickClass: () => 'nick', getAgents: () => [] }
const thinking = text => {
  const html = renderActivityGroup([{ from: 'fleet:gemini', timestamp: '2026-12-02T10:00:00Z', _isReasoning: true, _reasoning: text }], CTX)
  return Boolean(new JSDOM(`<body>${html}</body>`).window.document.querySelector('.activity-reasoning-folded'))
}

test('a thinking paragraph a line past the fold is shown whole; a long one still folds', () => {
  const sentence = 'The deck needs the Cornfield bound restated before the coffee slide uses it. '
  assert.equal(thinking(sentence.repeat(4).trim()), false, '~310 characters, one paragraph: about a line past 240')
  assert.equal(thinking(sentence.repeat(8).trim()), true, '~620 characters still folds')
  assert.equal(thinking('one\ntwo\nthree\nfour\nfive'), false, 'five lines against a three-line fold')
  assert.equal(thinking('1\n2\n3\n4\n5\n6'), true)
})

test('a fold measured in characters gets the same slack in lines of characters', () => {
  assert.equal(foldsPastText('x'.repeat(400), { lines: 3, chars: 240 }), false)
  assert.equal(foldsPastText('x'.repeat(401), { lines: 3, chars: 240 }), true)
  assert.equal(foldsPastText('x'.repeat(900), { lines: 12, chars: 800 }), false)
  assert.equal(foldsPastText('x'.repeat(961), { lines: 12, chars: 800 }), true)
})

// Skip, chat#11044877: "just add a fold limit for it like everything else". Thinking
// rows fold at the reader's `fold-reasoning-lines`, with the same slack, 0 = never.
const thinkingAt = (text, reasoning) => {
  const html = renderActivityGroup([{ from: 'fleet:gemini', timestamp: '2026-12-02T10:00:00Z', _isReasoning: true, _reasoning: text }],
    { ...CTX, foldHeights: { reasoning } })
  return Boolean(new JSDOM(`<body>${html}</body>`).window.document.querySelector('.activity-reasoning-folded'))
}
const numbered = n => Array.from({ length: n }, (_, i) => `Thought ${i + 1}`).join('\n')

test('thinking rows fold at the reader\'s reasoning fold limit', () => {
  assert.equal(thinkingAt(numbered(200), 0), false, '0 never folds')
  assert.equal(thinkingAt('x'.repeat(5000), 0), false, '0 never folds a long paragraph either')
  assert.equal(thinkingAt(numbered(8), 6), false, '6 lines plus 2 of slack')
  assert.equal(thinkingAt(numbered(9), 6), true)
  assert.equal(thinkingAt(numbered(6), undefined), true, 'unset keeps the default of 3')
  assert.equal(thinkingAt(numbered(5), undefined), false)
})
