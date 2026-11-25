import test from 'node:test'
import assert from 'node:assert/strict'

import { createTerminalRpc, softInterruptKeyForKind } from './terminal-rpc.mjs'

// agy 1.5.3, measured 2026-11-09: Escape cancels a running turn; Alt+M ('M-m')
// sends a queued message immediately and leaves the turn running.

function makeRpc(sessionKind, paneOrSequence = '', extra = {}) {
  const keys = []
  let captureIdx = 0
  const nextPane = () => {
    if (Array.isArray(paneOrSequence)) {
      const idx = Math.min(captureIdx++, paneOrSequence.length - 1)
      return paneOrSequence[idx] || ''
    }
    return paneOrSequence
  }
  const rpc = createTerminalRpc({
    tmuxArgs: [],
    log: { info() {}, warn() {}, error() {} },
    sendMsg() {},
    detectPrompt: () => ({ type: 'none' }),
    stripAnsi: extra.stripAnsi ?? null,
    promptCooldowns: new Map(),
    surfacedPrompts: new Map(),
    alivenessCache: new Map(),
    thinkingSpinnerRe: extra.thinkingSpinnerRe ?? /[✢✳✶✻✽·*]\s+\S+…|[A-Z][a-z]+ing…/,
    interruptHintRe: extra.interruptHintRe ?? /\b(?:esc|ctrl\+c)\s+to\s+(?:interrupt|cancel)\b/i,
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
    resolveMuseServeInterrupt: extra.resolveMuseServeInterrupt ?? (async () => null),
    resolveMuseServeState: extra.resolveMuseServeState ?? (() => null),
    execFileImpl: async (cmd, args) => {
      if (args.includes('send-keys')) {
        keys.push(args.at(-1))
        return { stdout: '' }
      }
      return { stdout: nextPane() }
    },
  })
  return { rpc, keys }
}

test('an interrupt sends Escape to an agy agent, as to every other harness', async () => {
  for (const kind of ['agy', 'claude', 'codex', null]) {
    const { rpc, keys } = makeRpc(kind, '>\n────────────────────\n? for shortcuts')
    const result = await rpc.handlers.interrupt({ agent: 'fleet:test' })
    assert.equal(result.stopped, true, String(kind))
    assert.deepEqual(keys, ['Escape'], String(kind))
  }
})

test('an agy hard interrupt does not cancel the following queued chat turn during observation', async () => {
  // A capture identifies the pane, not the turn. A queued notice can already
  // be running when the verification of the previous turn's Escape arrives.
  const nextTurn = '⠹ Thinking\n────────────────────\n>\n────────────────────\nesc to cancel'
  const idle = '>\n────────────────────\n? for shortcuts'
  const { rpc, keys } = makeRpc('agy', [nextTurn, idle])
  assert.deepEqual(await rpc.handlers.interrupt({ agent: 'fleet:test' }), { ok: true, stopped: true })
  assert.deepEqual(keys, ['Escape'])
})

test('a blank agy capture cannot confirm the interrupt or authorize another Escape', async () => {
  const { rpc, keys } = makeRpc('agy', '')
  assert.deepEqual(await rpc.handlers.interrupt({ agent: 'fleet:test' }), { ok: true, stopped: false })
  assert.deepEqual(keys, ['Escape'])
})

test('only the soft interrupt, which promotes a queued message, uses Alt+M for agy', () => {
  assert.equal(softInterruptKeyForKind('agy'), 'M-m')
  for (const kind of ['claude', 'codex', 'muse', 'goose', null]) assert.equal(softInterruptKeyForKind(kind), 'Escape')
})

test('agy soft-interrupt is a no-op when working with no queued message, and promotes with M-m when queued', async () => {
  const workingUnqueued = [
    '⠹ Thinking',
    '────────────────────────────────────────',
    '  > Type a message',
    '────────────────────────────────────────',
    '  gemini-3.1-pro (high) · esc to cancel',
  ].join('\n')
  const { rpc: rpcNoQueue, keys: keysNoQueue } = makeRpc('agy', workingUnqueued)
  const noQueueRes = await rpcNoQueue.handlers['soft-interrupt']({ agent: 'fleet:test' })
  assert.deepEqual(noQueueRes, { ok: true, promoted: false, reason: 'nothing-queued' })
  assert.deepEqual(keysNoQueue, [])

  // When a message is queued in agy 1.5.7, the footer replaces 'esc to cancel'
  // with 'Press up to edit queued messages' and shows '(alt+m to send immediately)'.
  const workingQueued = [
    '⠹ Running command',
    '  ▸ Check the status output (alt+m to send immediately)',
    '────────────────────────────────────────',
    '  > ',
    '────────────────────────────────────────',
    '  Press up to edit queued messages',
  ].join('\n')
  const { rpc: rpcQueued, keys: keysQueued } = makeRpc('agy', [workingQueued, workingUnqueued])
  const queuedRes = await rpcQueued.handlers['soft-interrupt']({ agent: 'fleet:test' })
  assert.deepEqual(queuedRes, { ok: true, promoted: true })
  assert.deepEqual(keysQueued, ['M-m'])

  const { rpc: rpcStuck, keys: keysStuck } = makeRpc('agy', [workingQueued, workingQueued])
  const stuckRes = await rpcStuck.handlers['soft-interrupt']({ agent: 'fleet:test' })
  assert.deepEqual(stuckRes, { ok: true, promoted: false, reason: 'timeout' })
  assert.deepEqual(keysStuck, ['M-m'])
})

test('codex ANSI-styled working footer and queued prompt are recognized by interrupt and soft-interrupt', async () => {
  const codexWorkingQueued = [
    '• Working (0s • \x1b[0;1mesc\x1b[0;2m to interrupt)',
    '  ← follow up once finished',
    '› ',
  ].join('\n')
  const codexAfterPromote = [
    '• Working (1s • \x1b[0;1mesc\x1b[0;2m to interrupt)',
    '› ',
  ].join('\n')
  const { rpc, keys } = makeRpc('codex', [codexWorkingQueued, codexAfterPromote])
  const res = await rpc.handlers['soft-interrupt']({ agent: 'fleet:test' })
  assert.deepEqual(res, { ok: true, promoted: true })
  assert.deepEqual(keys, ['Escape'])
})

test('muse interrupt uses MSP turn/cancel when serve-bound and falls back to Escape in TUI mode', async () => {
  let mspCalls = 0
  const { rpc: serveRpc, keys: serveKeys } = makeRpc('muse', '', {
    resolveMuseServeInterrupt: async ({ tmuxSession }) => {
      mspCalls++
      assert.equal(tmuxSession, 'fleet-test')
      return { ok: true, stopped: true, via: 'msp' }
    },
    resolveMuseServeState: () => ({ sessionId: 'sess-1', turnId: 'turn-1', status: 'working' }),
  })
  const intRes = await serveRpc.handlers.interrupt({ agent: 'fleet:test' })
  assert.deepEqual(intRes, { ok: true, stopped: true })
  assert.equal(mspCalls, 1)
  assert.deepEqual(serveKeys, [])

  const softRes = await serveRpc.handlers['soft-interrupt']({ agent: 'fleet:test' })
  assert.deepEqual(softRes, { ok: true, promoted: false, reason: 'nothing-queued' })
  assert.deepEqual(serveKeys, [])

  // TUI fallback when not serve-bound
  const { rpc: tuiRpc, keys: tuiKeys } = makeRpc('muse', '')
  const tuiRes = await tuiRpc.handlers.interrupt({ agent: 'fleet:test' })
  assert.deepEqual(tuiRes, { ok: true, stopped: true })
  assert.deepEqual(tuiKeys, ['Escape'])
})
