import assert from 'node:assert/strict'
import test from 'node:test'
import { runWakeRouteLifecycle } from './wake-route-lifecycle.mjs'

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
