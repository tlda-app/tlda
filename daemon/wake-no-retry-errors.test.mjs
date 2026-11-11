import test from 'node:test'
import assert from 'node:assert/strict'

import { createDaemonWakeCore } from './wake-core.mjs'

// Two errors end the wake loop after one attempt, for opposite reasons: a
// permanent resume error (stale session) fails identically every time, and a
// cap refusal names its own reason for the caller to act on. Anything else
// keeps retrying.

const facts = { mintId: 'mint-1', fleetId: 'fleet:abc', sessionId: 'sess-1', launchRecipe: { kind: 'claude' } }

function staleError() {
  const error = new Error('cannot resume some-agent: session sess-1 is in no config base (searched /a, /b)')
  error.code = 'stale-session'
  error.permanent = true
  return error
}

test('a permanent resume error attempts once and re-raises unwrapped', async () => {
  let attempts = 0
  const wake = createDaemonWakeCore({
    store: {
      resolve: () => facts,
      updateProcessState: (mintId, state) => ({ ...facts, processState: state }),
    },
    processAlive: async () => false,
    retryPolicy: () => ({ attempts: 6, delayMs: 0 }),
    resumeSession: async () => { attempts += 1; throw staleError() },
  })
  const error = await wake({ fleet_id: 'fleet:abc' }).then(
    () => { throw new Error('wake should have thrown') },
    e => e,
  )
  assert.equal(attempts, 1)
  assert.equal(error.code, 'stale-session')
  assert.equal(error.permanent, true)
  assert.match(error.message, /sess-1/)
})

test('a cap refusal attempts once and reports what it said', async () => {
  let attempts = 0
  const wake = createDaemonWakeCore({
    store: {
      resolve: () => facts,
      updateProcessState: (mintId, state) => ({ ...facts, processState: state }),
    },
    processAlive: async () => false,
    retryPolicy: () => ({ attempts: 6, delayMs: 0 }),
    resumeSession: async () => {
      attempts += 1
      const error = new Error('wake refused: 31 agents awake on mini:testing, cap is 31')
      error.code = 'cap-refused'
      throw error
    },
  })
  const error = await wake({ fleet_id: 'fleet:abc' }).then(
    () => { throw new Error('wake should have thrown') },
    e => e,
  )
  assert.equal(attempts, 1)
  assert.equal(error.code, 'cap-refused')
  assert.match(error.message, /cap is 31/)
})

test('a transient resume error keeps retrying', async () => {
  let attempts = 0
  const wake = createDaemonWakeCore({
    store: {
      resolve: () => facts,
      updateProcessState: (mintId, state) => ({ ...facts, processState: state }),
    },
    processAlive: async () => false,
    retryPolicy: () => ({ attempts: 3, delayMs: 0 }),
    resumeSession: async () => { attempts += 1; throw new Error('tmux hiccup') },
  })
  const error = await wake({ fleet_id: 'fleet:abc' }).then(
    () => { throw new Error('wake should have thrown') },
    e => e,
  )
  assert.equal(attempts, 3)
  assert.match(error.message, /did not produce a live runtime/)
  assert.match(error.message, /tmux hiccup/)
})

test('an exhausted runtime observation deadline ends even a CLI wake and keeps its evidence', async () => {
  let attempts = 0
  const failure = Object.assign(new Error(
    'wake gave up waiting for a verified harness runtime in fleet-probe after 300000ms. '
    + 'Runtime sessions: (none). Uncertain probes: (none). Observed at 2026-10-31T00:00:00.000Z.',
  ), { code: 'launch-runtime-unobserved' })
  const wake = createDaemonWakeCore({
    store: { resolve: () => facts },
    // The second probe must not override the gate's exhausted verification.
    processAlive: async () => attempts > 0,
    resumeSession: async () => { attempts += 1; throw failure },
    retryPolicy: () => ({ attempts: 6, delayMs: 100 }),
    sleep: async () => assert.fail('an exhausted verification must return to the caller'),
  })
  await assert.rejects(wake({ fleet_id: 'fleet:abc', wait_until_complete: true }), error => error === failure)
  assert.equal(attempts, 1)
})

test('a bot that exits just after launch cannot bypass its existing confirmation policy', async () => {
  let attempts = 0
  let launchProbes = 0
  const failure = Object.assign(new Error('wake gave up waiting for a verified harness runtime after 300000ms'),
    { code: 'launch-runtime-unobserved' })
  const wake = createDaemonWakeCore({
    store: { resolve: () => facts, updateProcessState: (mintId, processState) => ({ ...facts, processState }) },
    processAlive: async () => attempts === 1 && ++launchProbes === 1,
    resumeSession: async () => {
      if (++attempts === 2) throw failure
      return { tmux_session: 'fleet-probe' }
    },
    retryPolicy: () => ({ attempts: 6, delayMs: 100, confirmExisting: true }),
    sleep: async () => {},
  })
  await assert.rejects(wake({ fleet_id: 'fleet:abc', wait_until_complete: true }), error => error === failure)
  assert.equal(attempts, 2)
})

test('a newly launched bot uses the same confirmation count and delays as an existing bot', async () => {
  let started = false
  const delays = []
  const wake = createDaemonWakeCore({
    store: { resolve: () => facts, updateProcessState: (mintId, processState) => ({ ...facts, processState }) },
    processAlive: async () => started,
    resumeSession: async () => { started = true; return { tmux_session: 'fleet-probe' } },
    retryPolicy: () => ({ attempts: 6, delayMs: 100, confirmExisting: true }),
    sleep: async delay => delays.push(delay),
  })
  assert.equal((await wake({ fleet_id: 'fleet:abc', wait_until_complete: true })).ok, true)
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000])
})

test('persistent bot confirmation failures exhaust the configured attempts instead of retrying forever', async () => {
  let attempts = 0
  const wake = createDaemonWakeCore({
    store: { resolve: () => facts },
    processAlive: async () => false,
    resumeSession: async () => {
      if (++attempts > 6) throw Object.assign(new Error('test guard: unbounded retry'), { permanent: true })
      return { tmux_session: 'fleet-probe' }
    },
    retryPolicy: () => ({ attempts: 6, delayMs: 100, confirmExisting: true }),
    sleep: async () => {},
  })
  await assert.rejects(wake({ fleet_id: 'fleet:abc', wait_until_complete: true }),
    /after 6 attempts:.*fleet-probe.*no live runtime.*Observed at/)
  assert.equal(attempts, 6)
})

// deck-ui-owner, 2026-11-11: the launch started the process and then failed to
// deliver the login kickoff. The wake used to answer `alreadyAlive` and drop
// the error; the process will not log in, and the result has to say so.
test('a launch that started a process and then failed reports incomplete, not already alive', async () => {
  let probes = 0
  const wake = createDaemonWakeCore({
    store: {
      resolve: () => facts,
      updateProcessState: (mintId, state) => ({ ...facts, processState: state }),
    },
    processAlive: async () => { probes += 1; return probes > 1 },
    retryPolicy: () => ({ attempts: 6, delayMs: 0 }),
    resumeSession: async () => { throw new Error('Codex fleet kickoff was not delivered in tmux session fleet-x (last seen after 60000ms: mcp-starting)') },
  })
  const result = await wake({ fleet_id: 'fleet:abc' })
  assert.equal(result.alreadyAlive, undefined)
  assert.equal(result.resumed, true)
  assert.match(result.incomplete, /kickoff was not delivered .*mcp-starting/)
})
