import assert from 'node:assert/strict'
import test from 'node:test'

import { claudeComposerBox } from './status-classifier.mjs'

// Bottoms of panes captured from a real Claude Code 2.1 under tmux.
const RULE = '─'.repeat(120)
const pane = (...lines) => `${lines.join('\n')}\n`

test('an idle resumed Claude whose last reply says Working and Thinking is idle', () => {
  const box = claudeComposerBox(pane(
    '❯ say hello',
    '● Working on it. Thinking it over, all done.',
    '✻ Churned for 0s · done 2:13 AM',
    RULE, '❯ ', RULE,
    '  ⏸ manual mode on · ? for shortcuts',
  ))
  assert.deepEqual(box, { rows: [''], busy: false })
})

test('a running turn is busy whatever verb its spinner uses', () => {
  const box = claudeComposerBox(pane(
    '❯ take your time', '', '', '✽ Harmonizing…', '',
    RULE, '❯ ', RULE,
    '  ⏸ manual mode on · esc to interrupt · ← for agents',
  ))
  assert.equal(box.busy, true)
})

test('a three-row composer holding a stray 1 is found, with its rows', () => {
  // The composer a wake on the Mini left (2026-10-25): `1` and two newlines.
  const box = claudeComposerBox(pane(
    '✻ Sautéed for 18s · done 10:01 PM', '',
    RULE, '❯ 1', '', '', RULE,
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
  ))
  assert.deepEqual(box, { rows: ['1', '', ''], busy: false })
})

test('dim placeholder text is not input when read with escapes', () => {
  const box = claudeComposerBox(pane(
    RULE, '\x1b[38;5;246m❯\x1b[39m \x1b[2mTry "fix lint errors"\x1b[0m', RULE, '  ? for shortcuts',
  ), { escapes: true })
  assert.deepEqual(box.rows, [''])
})

test('no composer box while a startup dialog is up', () => {
  assert.equal(claudeComposerBox(pane(
    'WARNING: Loading development channels',
    '❯ 1. I am using this for local development',
    '  2. Exit',
    'Enter to confirm · Esc to cancel',
  )), null)
})

test('a numbered dialog drawn between rules is not a composer', () => {
  assert.equal(claudeComposerBox(pane(
    RULE, '❯ 1. I am using this for local development', '  2. Exit', RULE, 'Enter to confirm · Esc to cancel',
  )), null)
})
