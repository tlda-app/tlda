import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { paneAllowsCompletedTurn, paneReadyForInput } from './status-classifier.mjs'

// Panes captured with `tmux capture-pane -e -p` from live Claude agents on
// 2026-11-03 (idle on usage credits; stopped at the usage-limit menu).
const pane = name => readFileSync(new URL(`./fixtures/${name}.pane`, import.meta.url), 'utf8')

test('an idle Claude pane on usage credits is ready for input', () => {
  for (const name of ['claude-usage-credits-idle', 'claude-usage-credits-idle-no-hint']) {
    assert.equal(paneAllowsCompletedTurn('claude', pane(name)), true, `${name}: completed turn`)
  }
  // A cleared composer with only the footer: the whole frame is positive idle evidence.
  const frame = pane('claude-usage-credits-idle').split('\n').slice(2).join('\n')
  assert.equal(paneReadyForInput('claude', frame), true)
})

test('the usage-limit menu is a dialog and is never ready', () => {
  const menu = pane('claude-usage-limit-menu')
  assert.equal(paneReadyForInput('claude', menu), false)
  assert.equal(paneAllowsCompletedTurn('claude', menu), false)
})

test('queued input or a dialog above the credits footer is not ready', () => {
  const idle = pane('claude-usage-credits-idle')
  const queued = idle.replace('❯', '❯ real pending input')
  assert.equal(paneAllowsCompletedTurn('claude', queued), false)
  assert.equal(paneAllowsCompletedTurn('claude', `Allow access to this file?\n${idle}`), false)
  assert.equal(paneAllowsCompletedTurn('claude', `${idle}unparsed extra line\n`), false)
})
