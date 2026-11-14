import assert from 'node:assert/strict'
import test from 'node:test'

import { createTerminalRpc } from './terminal-rpc.mjs'

// kill-session answers `ok` in three different situations and only two of them
// mean the agent went down. A caller that hibernates on the strength of `ok`
// alone marks an agent hibernating that is still running, so it re-announces as
// awake and gets re-hibernated every idle period forever. `terminal_unresolved`
// is what separates "I did nothing and know nothing about this agent" from the
// two real outcomes; these tests pin that field to those three branches.

function makeRpc({ ledgerRow, execFileImpl, mintRow = null, mintCalls = null, daemonKey = 'mini:testing', observeSessionOwner = null }) {
  const calls = []
  const rpc = createTerminalRpc({
    daemonKey,
    observeSessionOwner,
    resolveMintSession: ({ agentId }) => {
      mintCalls?.push(agentId)
      if (mintRow == null) return null
      return { tmuxSession: mintRow.tmux_session || null, daemonKey: mintRow.daemon_key || null }
    },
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
    onArmBySession() {},
    onSessionInventoryChanged() {},
    onPlanModeSeen() {},
    onPlanModeGone() {},
    hasPlanMode: () => false,
    resolveAgentRoute: () => ({ agent_id: 'fleet:test', session_id: 'session-1', tmux_session: 'fleet-test' }),
    resolveTerminalAgent: () => ledgerRow,
    validateTmuxOwner: () => true,
    execFileImpl: async (cmd, ...rest) => {
      calls.push([cmd, ...rest[0]])
      return execFileImpl ? execFileImpl(cmd, rest[0]) : { stdout: '' }
    },
  })
  return { rpc, calls }
}

test('no ledger row for this agent: kill-session reports terminal_unresolved and touches no tmux', async () => {
  const { rpc, calls } = makeRpc({ ledgerRow: null })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.equal(result.terminal_unresolved, true, 'an unplaceable agent must say so, not just already_unavailable')
  assert.equal(
    calls.filter(call => call[1] === 'kill-session').length,
    0,
    'nothing was killed, so no kill-session may have been issued',
  )
})

test('ledger row with no tmux session recorded is also terminal_unresolved', async () => {
  const { rpc } = makeRpc({ ledgerRow: { id: 'fleet:test', sessionId: null, tmuxSession: null } })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.terminal_unresolved, true)
})

test('a session that really is killed is not terminal_unresolved', async () => {
  const { rpc, calls } = makeRpc({
    ledgerRow: { id: 'fleet:test', sessionId: 'session-1', tmuxSession: 'fleet-test' },
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.equal(result.terminal_unresolved, undefined, 'a real kill must not look like an unplaceable agent')
  assert.equal(result.already_unavailable, undefined)
  assert.ok(
    calls.some(call => call[1] === 'kill-session'),
    'the tmux session should actually have been killed',
  )
})

test('a tmux session that was already gone is already_unavailable but NOT terminal_unresolved', async () => {
  const { rpc } = makeRpc({
    ledgerRow: { id: 'fleet:test', sessionId: 'session-1', tmuxSession: 'fleet-test' },
    execFileImpl: (_cmd, args) => {
      if (args.includes('kill-session')) {
        const error = new Error("can't find session: fleet-test")
        error.stderr = "can't find session: fleet-test"
        throw error
      }
      return { stdout: '' }
    },
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.equal(result.already_unavailable, true)
  assert.equal(
    result.terminal_unresolved,
    undefined,
    'the agent really is down here, so hibernating on this reply is correct',
  )
})

// F2: no ledger binding resolves the kill target from the durable mint row,
// verified against the row's own daemon_key. No row, or a row for another
// daemon, stays terminal_unresolved — conventional names are never guessed.

test('no ledger row but a mint row for this daemon: kill-session reaps the recorded session', async () => {
  const { rpc, calls } = makeRpc({
    ledgerRow: null,
    mintRow: { tmux_session: 'fleet-never-joined', daemon_key: 'mini:testing' },
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.equal(result.terminal_unresolved, undefined)
  assert.equal(result.resolved_via, 'mint-row')
  assert.ok(
    calls.some(call => call[1] === 'kill-session' && call.includes('=fleet-never-joined')),
    'the recorded session should actually have been killed (exact-target form)',
  )
})

test('mint row for another daemon: kill-session stays unresolved and kills nothing', async () => {
  const { rpc, calls } = makeRpc({
    ledgerRow: null,
    mintRow: { tmux_session: 'fleet-elsewhere', daemon_key: 'air:testing' },
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.equal(result.terminal_unresolved, true)
  assert.equal(
    calls.filter(call => call[1] === 'kill-session').length,
    0,
    'a foreign mint row must never trigger a kill',
  )
})

test('no ledger row and no mint row: kill-session stays unresolved (resolver consulted, nothing found)', async () => {
  const mintCalls = []
  const { rpc, calls } = makeRpc({ ledgerRow: null, mintRow: null, mintCalls })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.equal(result.terminal_unresolved, true)
  assert.deepEqual(mintCalls, ['fleet:test'])
  assert.equal(calls.filter(call => call[1] === 'kill-session').length, 0)
})

test('ledger row present: the mint row is never consulted', async () => {
  const mintCalls = []
  const { rpc } = makeRpc({
    ledgerRow: { id: 'fleet:test', sessionId: 'session-1', tmuxSession: 'fleet-test' },
    mintRow: { tmux_session: 'fleet-wrong', daemon_key: 'mini:testing' },
    mintCalls,
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.equal(result.resolved_via, undefined)
  assert.deepEqual(mintCalls, [], 'a bound agent kills by its binding, not by the mint row')
})

test('kill-session waits for a lingering OS process with the same sessionId to exit before returning', async () => {
  let probeCount = 0
  const rpc = createTerminalRpc({
    daemonKey: 'mini:testing',
    resolveMintSession: () => null,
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
    onArmBySession() {},
    onSessionInventoryChanged() {},
    onPlanModeSeen() {},
    onPlanModeGone() {},
    hasPlanMode: () => false,
    resolveAgentRoute: () => ({ agent_id: 'fleet:test', session_id: 'session-1', tmux_session: 'fleet-test' }),
    resolveTerminalAgent: () => ({ id: 'fleet:test', sessionId: 'session-1', tmuxSession: 'fleet-test' }),
    validateTmuxOwner: () => true,
    execFileImpl: async () => ({ stdout: '' }),
    findLiveSessionProcess: async ({ sessionId, fleetId }) => {
      assert.equal(sessionId, 'session-1')
      assert.equal(fleetId, 'fleet:test')
      probeCount += 1
      return probeCount < 3 ? { pid: 42424, args: 'claude --resume session-1' } : null
    },
    killExitTimeoutMs: 500,
    killExitPollMs: 5,
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.equal(probeCount, 3, 'kill-session must poll until the killed session process leaves ps')
})

// Kill during startup (2026-11-14): the binding is not the only record of
// where a starting agent runs. With an observer, the mint row's session and a
// session the caller names are killed too -- but only when their processes are
// observed carrying this agent's fleet id.

const killedSessions = calls => calls.filter(call => call[1] === 'kill-session').map(call => call[3])

test('bound agent: the mint row session is also killed when observed as this agent', async () => {
  const { rpc, calls } = makeRpc({
    ledgerRow: { id: 'fleet:test', sessionId: 'session-1', tmuxSession: 'fleet-test' },
    mintRow: { tmux_session: 'fleet-test-0ca0d934', daemon_key: 'mini:testing' },
    observeSessionOwner: ({ tmuxSession }) => (tmuxSession === 'fleet-test-0ca0d934' ? { fleetId: 'fleet:test' } : null),
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.deepEqual(killedSessions(calls).sort(), ['=fleet-test', '=fleet-test-0ca0d934'])
  assert.deepEqual(result.killed_sessions, ['fleet-test', 'fleet-test-0ca0d934'])
})

test('bound agent: a mint row session running another agent is not killed', async () => {
  const { rpc, calls } = makeRpc({
    ledgerRow: { id: 'fleet:test', sessionId: 'session-1', tmuxSession: 'fleet-test' },
    mintRow: { tmux_session: 'fleet-other', daemon_key: 'mini:testing' },
    observeSessionOwner: () => ({ fleetId: 'fleet:other' }),
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.deepEqual(killedSessions(calls), ['=fleet-test'])
})

test('binding already absent but the real session is observed: it is killed and the reply is not already_unavailable', async () => {
  const { rpc, calls } = makeRpc({
    ledgerRow: { id: 'fleet:test', sessionId: 'session-1', tmuxSession: 'fleet-test' },
    mintRow: { tmux_session: 'fleet-test-0ca0d934', daemon_key: 'mini:testing' },
    observeSessionOwner: ({ tmuxSession }) => (tmuxSession === 'fleet-test-0ca0d934' ? { fleetId: 'fleet:test' } : null),
    execFileImpl: (_cmd, args) => {
      if (args.includes('kill-session') && args.includes('=fleet-test')) {
        const error = new Error("can't find session: fleet-test")
        error.stderr = "can't find session: fleet-test"
        throw error
      }
      return { stdout: '' }
    },
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, true)
  assert.equal(result.already_unavailable, undefined, 'the agent was running; saying it was already gone is the defect')
  assert.deepEqual(result.killed_sessions, ['fleet-test-0ca0d934'])
  assert.ok(killedSessions(calls).includes('=fleet-test-0ca0d934'))
})

test('no record at all, but the caller names a session observed as this agent: it is killed', async () => {
  const { rpc, calls } = makeRpc({
    ledgerRow: null,
    mintRow: null,
    observeSessionOwner: ({ tmuxSession }) => (tmuxSession === 'fleet-stale' ? { fleetId: 'fleet:test' } : null),
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test', tmux_session: 'fleet-stale' })

  assert.equal(result.ok, true)
  assert.equal(result.terminal_unresolved, undefined)
  assert.deepEqual(killedSessions(calls), ['=fleet-stale'])
})

test('a named session observed as someone else is never killed', async () => {
  const { rpc, calls } = makeRpc({
    ledgerRow: null,
    mintRow: null,
    observeSessionOwner: () => ({ fleetId: 'fleet:other' }),
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test', tmux_session: 'fleet-other' })

  assert.equal(result.terminal_unresolved, true)
  assert.deepEqual(killedSessions(calls), [])
})

test('a session still listed after the kill is reported, not answered ok', async () => {
  const { rpc } = makeRpc({
    ledgerRow: { id: 'fleet:test', sessionId: 'session-1', tmuxSession: 'fleet-test' },
    mintRow: { tmux_session: 'fleet-test-0ca0d934', daemon_key: 'mini:testing' },
    observeSessionOwner: () => ({ fleetId: 'fleet:test' }),
    execFileImpl: (_cmd, args) => (args.includes('list-sessions') ? { stdout: 'fleet-test-0ca0d934\t11929\n' } : { stdout: '' }),
  })

  const result = await rpc.handlers['kill-session']({ agent_id: 'fleet:test' })

  assert.equal(result.ok, false)
  assert.deepEqual(result.still_running, ['fleet-test-0ca0d934'])
})
