import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertMoveAccountKillSucceeded,
  runMoveAccountLifecycle,
  runWakeRouteLifecycle,
} from './wake-route-lifecycle.mjs'

test('an account move carries the selected account to the daemon wake, and the identity cannot be overridden', async () => {
  const sent = []
  const result = await runWakeRouteLifecycle({
    agentId: 'fleet:example',
    daemonKey: 'machine:env',
    ownerDaemon: { readyState: 1 },
    wakeParams: { claudeCenter: 'team', fleet_id: 'fleet:other' },
    rpcOptions: { timeoutMs: 1 },
    sendDaemonDurable: async (key, op, payload, options) => { sent.push({ key, op, payload, options }); return { ok: true } },
    getAgentDaemonRoute: async () => ({ daemon_key: 'machine:env' }),
  })
  assert.deepEqual(sent, [{ key: 'machine:env', op: 'wake', payload: { claudeCenter: 'team', fleet_id: 'fleet:example' }, options: { timeoutMs: 1 } }])
  assert.equal(result.action, 'respawned')
})

test('a plain wake sends only the identity', async () => {
  const sent = []
  await runWakeRouteLifecycle({
    agentId: 'fleet:example',
    daemonKey: 'machine:env',
    ownerDaemon: { readyState: 1 },
    sendDaemonDurable: async (key, op, payload) => { sent.push(payload); return { ok: true } },
    getAgentDaemonRoute: async () => ({ daemon_key: 'machine:env' }),
  })
  assert.deepEqual(sent, [{ fleet_id: 'fleet:example' }])
})

test('runMoveAccountLifecycle fails fast without waking when kill-session is held, unknown, or terminal_unresolved on an awake agent', async () => {
  const agent = {
    id: 'fleet:example',
    friendly_name: 'agent-alpha',
    runtime_status: { kind: 'ai', status: 'awake' },
  }
  const seat = { daemon_key: 'machine:env', session_id: 'sess-1', tmux_session: 'fleet-alpha' }
  const choices = {
    accounts: [{ name: 'max', available: true }, { name: 'team', available: true }],
    current: 'max',
  }

  for (const [killReply, expectedSnippet] of [
    [{ held: true, reason: 'daemon-offline' }, 'daemon-offline'],
    [{ unknown: true, error: 'daemon timed out after 10000ms' }, 'daemon timed out after 10000ms'],
    [{ ok: true, terminal_unresolved: true }, 'no terminal binding for agent-alpha'],
    [{ ok: false, error: 'tmux failed' }, 'tmux failed'],
  ]) {
    const rpcCalls = []
    const broadcasts = []
    await assert.rejects(
      () => runMoveAccountLifecycle({
        agent,
        daemonKey: seat.daemon_key,
        ownerDaemon: { readyState: 1 },
        account: 'team',
        choices,
        killPayload: { agent_id: agent.id },
        sendDaemonDurable: async (_key, op, payload) => {
          rpcCalls.push({ op, payload })
          if (op === 'kill-session') return killReply
          return { ok: true }
        },
        getAgentDaemonRoute: async () => seat,
        broadcastState: id => broadcasts.push(id),
      }),
      new RegExp(expectedSnippet.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    )
    assert.deepEqual(
      rpcCalls.map(c => c.op),
      ['kill-session'],
      `must not issue wake when kill-session returned ${JSON.stringify(killReply)}`,
    )
    assert.deepEqual(broadcasts, [], 'must not broadcast state on failed kill-session')
  }
})

test('runMoveAccountLifecycle allows terminal_unresolved when the agent is already hibernating and passes agent.id to broadcastState', async () => {
  const hibernatingAgent = {
    id: 'fleet:hibernating-1',
    friendly_name: 'hibernating-alpha',
    runtime_status: { kind: 'ai', status: 'hibernating' },
  }
  const seat = { daemon_key: 'machine:env', session_id: 'sess-1', tmux_session: null }
  const choices = {
    accounts: [{ name: 'max', available: true }, { name: 'team', available: true }],
    current: 'team',
  }
  const rpcCalls = []
  const broadcasts = []

  const result = await runMoveAccountLifecycle({
    agent: hibernatingAgent,
    daemonKey: seat.daemon_key,
    ownerDaemon: { readyState: 1 },
    account: 'max',
    choices,
    killPayload: { agent_id: hibernatingAgent.id },
    sendDaemonDurable: async (_key, op, payload) => {
      rpcCalls.push({ op, payload })
      if (op === 'kill-session') return { ok: true, terminal_unresolved: true }
      return { ok: true, action: 'respawned', claudeCenter: 'max' }
    },
    getAgentDaemonRoute: async () => seat,
    broadcastState: id => broadcasts.push(id),
  })

  assert.equal(result.ok, true)
  assert.equal(result.account, 'max')
  assert.equal(result.action, 'respawned')
  assert.deepEqual(rpcCalls.map(c => c.op), ['kill-session', 'wake'])
  assert.deepEqual(broadcasts, ['fleet:hibernating-1'], 'broadcastState must receive agent.id')
})

test('assertMoveAccountKillSucceeded accepts normal kill and already_unavailable', () => {
  const awakeAgent = { id: 'fleet:awake-1', friendly_name: 'awake-alpha', runtime_status: { status: 'awake' } }
  assert.doesNotThrow(() => assertMoveAccountKillSucceeded({ agent: awakeAgent, daemonKey: 'machine:env', account: 'max', killResult: { ok: true } }))
  assert.doesNotThrow(() => assertMoveAccountKillSucceeded({ agent: awakeAgent, daemonKey: 'machine:env', account: 'max', killResult: { ok: true, already_unavailable: true } }))
})
