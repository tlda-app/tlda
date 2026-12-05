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

// Captured 2026-11-09 from a Claude agent waiting on its weekly usage reset.
test('a Claude pane waiting on its usage reset allows a completed turn; the menu and live work still refuse', () => {
  const waiting = pane('claude-usage-limit-waiting')
  assert.equal(paneAllowsCompletedTurn('claude', waiting), true)
  assert.equal(paneAllowsCompletedTurn('claude', waiting.replace('❯', '❯ real pending input')), false)
  assert.equal(paneAllowsCompletedTurn('claude', `${waiting}\n✻ Working… (esc to interrupt)`), false)
  assert.equal(paneAllowsCompletedTurn('claude', waiting.replace('Usage limit reached', 'Something else')), false)
})

// class-content-lead, captured 2026-12-02: a Claude that could not update itself
// draws `✘ Auto-update failed: … · Run claude doctor` as a footer row of its own.
// Read as footer text it kept seven idle seats at `unknown`, and none hibernated.
test('an auto-update-failed notice under the composer is idle chrome, not input', () => {
  const idle = pane('claude-idle-auto-update-failed')
  assert.equal(paneAllowsCompletedTurn('claude', idle), true)
  // Only that notice: any other row under the composer still holds.
  // (The capture colours each word separately, so the swap is of one word.)
  const other = idle.replace('Auto-update', 'Something')
  assert.notEqual(other, idle)
  assert.equal(paneAllowsCompletedTurn('claude', other), false)
  assert.equal(paneAllowsCompletedTurn('claude', idle.replace('❯', '❯ real pending input')), false)
})

// waffles, 2026-12-05: a Claude in manual mode never read as idle, so automatic
// hibernation held it all night as `local-idle-unconfirmed`. The footer rows
// are as captured from it (text only); the composer and rules are from a live
// Claude pane captured with escapes.
test('an idle Claude in manual mode is ready for input; a draft still is not', () => {
  const idle = pane('claude-manual-mode-idle')
  assert.equal(paneReadyForInput('claude', idle), true)
  assert.equal(paneAllowsCompletedTurn('claude', idle), true)
  const draft = idle.replace('❯ ', '❯ an unsent reply')
  assert.equal(paneReadyForInput('claude', draft), false)
  assert.equal(paneAllowsCompletedTurn('claude', draft), false)
})
