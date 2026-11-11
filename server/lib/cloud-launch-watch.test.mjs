import assert from 'node:assert/strict'
import test from 'node:test'

import { createCloudLaunchWatch } from './cloud-launch-watch.mjs'

// Timers run when the test says so, in order.
function harness({ states = [], routes = [], checksMs = [10, 20, 30] } = {}) {
  const timers = []
  const calls = { retired: [], notices: [], reads: 0 }
  const watch = createCloudLaunchWatch({
    machines: { 'claude-cloud-x': { accountContext: '/accounts/x' } },
    readSessionState: async (context, session) => {
      assert.equal(context, '/accounts/x')
      assert.equal(session, 'session_one')
      const next = states[calls.reads++]
      if (next instanceof Error) throw next
      return { status: 200, state: next ?? { session: 'active', bucket: 'running', initErrorKind: null } }
    },
    fleetStore: { getAgentDaemonRoute: async () => routes.shift() ?? null },
    retire: async (agentId, reason) => { calls.retired.push([agentId, reason]) },
    notify: async (to, text, metadata) => { calls.notices.push({ to, text, metadata }) },
    checksMs,
    setTimer: fn => { timers.push(fn); return {} },
    log: () => {},
  })
  const launch = { machine: 'claude-cloud-x', session: 'session_one', agentId: 'fleet:one', name: 'probe', launchedBy: 'fleet:pm', sessionUrl: 'https://claude.ai/code/session_one' }
  const runNext = async () => { const fn = timers.shift(); assert.ok(fn, 'a check is scheduled'); fn(); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)) }
  return { watch, launch, calls, timers, runNext }
}

test('a session that fails to initialize retires its agent and tells the launcher why', async () => {
  const h = harness({ states: [{ session: 'archived', bucket: 'failed', initErrorKind: 'init_script' }] })
  h.watch(h.launch)
  await h.runNext()
  assert.deepEqual(h.calls.retired, [['fleet:one', 'cloud-session-init_script']])
  assert.equal(h.calls.notices.length, 1)
  assert.equal(h.calls.notices[0].to, 'fleet:pm')
  assert.match(h.calls.notices[0].text, /`probe` did not start.*failed to initialize \(init_script\).*fleet:one is retired/)
  assert.equal(h.timers.length, 0, 'the watch ends')
})

test('a session that joins ends the watch without a word', async () => {
  const h = harness({ routes: [null, { daemon_key: 'claude-cloud-x:cloud' }] })
  h.watch(h.launch)
  await h.runNext()
  await h.runNext()
  assert.equal(h.calls.notices.length, 0)
  assert.equal(h.calls.retired.length, 0)
  assert.equal(h.timers.length, 0)
})

test('a running session that never joins is reported after the last check and left as it is', async () => {
  const h = harness()
  h.watch(h.launch)
  await h.runNext()
  await h.runNext()
  await h.runNext()
  assert.equal(h.calls.retired.length, 0)
  assert.equal(h.calls.notices.length, 1)
  assert.match(h.calls.notices[0].text, /`probe` has not joined.*is active .*fleet:one has not logged in/)
})

test('an unreadable state is not a verdict: the watch keeps checking', async () => {
  const h = harness({ states: [new Error('request did not complete'), { session: 'archived', bucket: 'failed', initErrorKind: null }] })
  h.watch(h.launch)
  await h.runNext()
  assert.equal(h.calls.notices.length, 0)
  await h.runNext()
  assert.deepEqual(h.calls.retired, [['fleet:one', 'cloud-session-failed']])
})

test('one watch per agent', async () => {
  const h = harness()
  h.watch(h.launch)
  h.watch(h.launch)
  assert.equal(h.timers.length, 1)
})
