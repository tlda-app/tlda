import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyPane, paneAllowsCompletedTurn } from './status-classifier.mjs'

test('agy pane with queued message footer and running background-task bar still classifies as thinking', () => {
  // Captured 2026-12-03 from live working agy panes: when a message is queued
  // behind an active turn, agy replaces `esc to cancel` with
  // `Press up to edit queued messages`, and a background-task bar pushes the
  // footer down.
  const queuedWithBgTask = [
    '● Ran 2 commands',
    '○ Running (ls -la agent-runtime/) (ctrl+o to expand)',
    '⣽  Running command... 1s',
    '└ Tip: When reviewing a file edit, press f to see the full diff.',
    '▸ 📬 Check your inbox(). You have a message from skip: ... (alt+m to send immediately)',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '  ● [22:56:44] sh run-dryrun.sh running',
    '────────────────────────────────────────────────────────────',
    '  Press up to edit queued messages    auto · Gemini 4 Neon · high · 1 task(s) · /tasks',
    '',
    '',
  ].join('\n')

  const res = classifyPane('agy', queuedWithBgTask)
  assert.equal(res.thinking, true)
  assert.equal(res.approval, false)
  assert.equal(paneAllowsCompletedTurn('agy', queuedWithBgTask), false)
})

test('agy pane with queued message footer and no spinner still classifies as thinking', () => {
  const queuedNoSpinner = [
    '  ● Prepare findings and proposal',
    '▸ 📬 Check your inbox(). (alt+m to send immediately)',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '  Press up to edit queued messages    auto · Gemini 4 Carbon · high',
  ].join('\n')

  assert.equal(classifyPane('agy', queuedNoSpinner).thinking, true)
})

test('idle agy pane with shortcuts footer never classifies as thinking even if scrollback has a spinner glyph', () => {
  const idlePane = [
    '  note: ⣽ spinner example from earlier log',
    '────────────────────────────────────────────────────────────',
    '>',
    '────────────────────────────────────────────────────────────',
    '? for shortcuts    auto · Gemini 4 Neon · high',
  ].join('\n')

  const res = classifyPane('agy', idlePane)
  assert.equal(res.thinking, false)
  assert.equal(paneAllowsCompletedTurn('agy', idlePane), true)
})

test('agy approval dialog stays approval=true and thinking=false', () => {
  const approvalPane = [
    'Run this command?',
    '> 1. Yes',
    '  2. No',
    'esc to cancel',
  ].join('\n')

  const res = classifyPane('agy', approvalPane)
  assert.equal(res.approval, true)
  assert.equal(res.thinking, false)
})
