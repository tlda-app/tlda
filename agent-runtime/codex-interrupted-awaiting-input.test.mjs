import assert from 'node:assert/strict'
import test from 'node:test'

import { codexAwaitingInputAfterInterrupt, paneReadyForInput } from './status-classifier.mjs'

// Captured with escapes from Codex 0.170 on 2026-12-05: a turn interrupted
// while `sleep 600` ran in a background terminal. Only the footer's working
// directory is replaced.
const INTERRUPTED_WITH_BACKGROUND_TERMINAL = [
  "\u25a0 Conversation interrupted - use /feedback if something went wrong",
  "\u001b[2m  1 background terminal running \u00b7 /ps to view \u00b7 /stop to close\u001b[0m",
  "\u001b[1m\u203a\u001b[0m \u001b[2mAsk Codex to do anything\u001b[0m",
  "  \u001b[38;2;246;226;183mGPT-6.2-Sol low\u001b[39m \u00b7 \u001b[38;2;171;223;167m/example/work\u001b[39m \u00b7 \u001b[38;2;137;180;250mStart background sleep\u001b[39m",
  "  \u001b[1m\u2190\u001b[0m for agents \u00b7 \u001b[1m?\u001b[0m for shortcuts                                                                                                      \u26a0 \u001b[38;2;196;167;103m3 warnings\u001b[39m \u00b7 \u001b[1mf2\u001b[0m to view",
].join('\n')
const withoutBackgroundTerminal = INTERRUPTED_WITH_BACKGROUND_TERMINAL.split('\n').filter(line => !line.includes('background terminal')).join('\n')

test('an interrupted Codex with a background terminal is awaiting input for a notice', () => {
  assert.equal(codexAwaitingInputAfterInterrupt(INTERRUPTED_WITH_BACKGROUND_TERMINAL), true)
  assert.equal(codexAwaitingInputAfterInterrupt(withoutBackgroundTerminal), true)
})

// Hibernation reads paneReadyForInput, and hibernating would stop the
// background command: that reading is unchanged.
test('paneReadyForInput still reads a running background terminal as not idle', () => {
  assert.equal(paneReadyForInput('codex', INTERRUPTED_WITH_BACKGROUND_TERMINAL), false)
  assert.equal(paneReadyForInput('codex', withoutBackgroundTerminal), true)
})

test('a running turn or a typed draft is not awaiting input', () => {
  const midTurn = INTERRUPTED_WITH_BACKGROUND_TERMINAL.replace(/^■ Conversation interrupted[^\n]*$/m, '• Working (7s • esc to interrupt)')
  assert.equal(codexAwaitingInputAfterInterrupt(midTurn), false)
  const draft = INTERRUPTED_WITH_BACKGROUND_TERMINAL.replace('\x1b[2mAsk Codex to do anything\x1b[0m', 'a draft somebody typed')
  assert.equal(codexAwaitingInputAfterInterrupt(draft), false)
})
