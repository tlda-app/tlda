import test from 'node:test'
import assert from 'node:assert/strict'
import { observedTerminalReport } from './observed-terminal.mjs'

test('Carbon startup notice does not relay its bogus quota footer as failure evidence', () => {
  const pane = 'Reading file...\nesc to cancel\x1b[39m   auto · Gemini 4 Carbon · high · \x1b[31mAI: Out of credits\n'
  const report = observedTerminalReport('agent', pane, '2026-11-19T05:15:53Z')
  assert.doesNotMatch(report, /Out of credits/)
  assert.match(report, /Reading file/)
  assert.match(report, /esc to cancel/)
  assert.match(report, /does not establish a runtime failure/)
})

test('real provider and tool errors, and other harness output, remain visible', () => {
  for (const pane of ['API error: Out of credits', 'Command failed: no credits', 'Claude: Out of credits']) {
    assert.ok(observedTerminalReport('agent', pane, 'now').includes(pane))
  }
})
