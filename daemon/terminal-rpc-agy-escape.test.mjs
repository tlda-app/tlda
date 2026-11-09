import test from 'node:test'
import assert from 'node:assert/strict'

import { createTerminalRpc, softInterruptKeyForKind } from './terminal-rpc.mjs'

// agy 1.5.3, measured 2026-11-09: Escape cancels a running turn; Alt+M ('M-m')
// sends a queued message immediately and leaves the turn running.

function makeRpc(sessionKind, pane = '') {
  const keys = []
  const rpc = createTerminalRpc({
    tmuxArgs: [],
    log: { info() {}, warn() {}, error() {} },
    sendMsg() {},
    detectPrompt: () => ({ type: 'none' }),
    stripAnsi: value => String(value || ''),
    promptCooldowns: new Map(),
    surfacedPrompts: new Map(),
    alivenessCache: new Map(),
    thinkingSpinnerRe: /never-matches/,
    interruptHintRe: /never-matches/,
    thinkingScanLines: 20,
    terminalSizePollMs: 5000,
    decideTerminalWatchExit: () => ({ terminalDead: false }),
    onArmAgent() {},
    onArmBySession() {},
    onSessionInventoryChanged() {},
    onPlanModeSeen() {},
    onPlanModeGone() {},
    hasPlanMode: () => false,
    resolveAgentRoute: () => ({ agent_id: 'fleet:test', session_id: 'session-1', tmux_session: 'fleet-test', session_kind: sessionKind }),
    resolveTerminalAgent: () => null,
    validateTmuxOwner: () => true,
    execFileImpl: async (cmd, args) => {
      if (args.includes('send-keys')) keys.push(args.at(-1))
      return { stdout: pane }
    },
  })
  return { rpc, keys }
}

test('an interrupt sends Escape to an agy agent, as to every other harness', async () => {
  for (const kind of ['agy', 'claude', 'codex', null]) {
    const { rpc, keys } = makeRpc(kind)
    const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
    assert.equal(result.stopped, true, String(kind))
    assert.deepEqual(keys, ['Escape'], String(kind))
  }
})

test('only the soft interrupt, which promotes a queued message, uses Alt+M for agy', () => {
  assert.equal(softInterruptKeyForKind('agy'), 'M-m')
  for (const kind of ['claude', 'codex', 'muse', 'goose', null]) assert.equal(softInterruptKeyForKind(kind), 'Escape')
})
