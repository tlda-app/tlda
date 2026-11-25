import assert from 'node:assert/strict'
import test from 'node:test'
import { createDaemonWakeCore } from './wake-core.mjs'
import { recordWakeClaudeCenter } from './wake-center.mjs'

const facts = {
  mintId: 'example-mint', fleetId: 'fleet:example', sessionId: 'native-session', joinedAt: 'joined',
  launchRecipe: { kind: 'claude', model: 'example' }, processState: { tmux_session: 'old-binding' },
}

for (const timing of ['immediately', 'during the retry delay']) {
  test(`wake saves and returns the second launch when it becomes ready ${timing}`, async () => {
    const first = { tmux_session: 'fleet-example', session_id: facts.sessionId, session_base: '/first' }
    const second = { ...first, session_base: '/second' }
    const writes = []
    let launches = 0
    let ready = false
    const wake = createDaemonWakeCore({
      store: {
        resolve: () => facts,
        updateProcessState: (mintId, state) => {
          writes.push(state)
          return { ...facts, processState: state }
        },
      },
      resumeSession: async () => {
        launches += 1
        return launches === 1 ? first : second
      },
      processAlive: async current => current.processState === second && (timing === 'immediately' || ready),
      retryPolicy: () => ({ attempts: 3, delayMs: 1 }),
      sleep: async () => { ready = launches === 2 },
    })

    const result = await wake({ fleet_id: facts.fleetId })
    assert.equal(launches, 2)
    assert.deepEqual(writes, [second])
    assert.deepEqual(result, { ok: true, resumed: true, ...facts, processState: second, ...second })
  })
}

for (const confirmExisting of [false, true]) {
  test(`delayed readiness confirms this request's launch before retrying (confirmation=${confirmExisting})`, async () => {
    const launched = { tmux_session: 'fleet-example', session_id: facts.sessionId }
    let launches = 0
    let ready = false
    let readyProbes = 0
    let savedRecipe
    const store = {
      resolve: () => facts,
      get: () => facts,
      updateProcessState: (id, state) => {
        assert.equal(id, facts.mintId)
        assert.equal(state, launched)
        return { ...facts, processState: state }
      },
      updateLaunchRecipe: (id, recipe) => { savedRecipe = recipe },
    }
    const wake = createDaemonWakeCore({
      store,
      processAlive: async current => {
        if (current.processState !== launched || !ready) return false
        readyProbes += 1
        return true
      },
      resumeSession: async () => {
        launches += 1
        if (launches > 1) throw Object.assign(new Error('cap counts the launched runtime'), { code: 'cap-refused' })
        return launched
      },
      retryPolicy: () => ({ attempts: 6, confirmExisting, confirmAttempts: 3 }),
      sleep: async () => { ready = true },
    })
    const result = await wake({ fleet_id: facts.fleetId, wait_until_complete: true })
    assert.equal(result.ok, true)
    assert.equal(result.resumed, true)
    assert.equal(result.alreadyAlive, undefined)
    assert.equal(launches, 1)
    assert.equal(readyProbes, confirmExisting ? 3 : 1)
    recordWakeClaudeCenter({ store, mintId: facts.mintId, center: 'team', result })
    assert.deepEqual(savedRecipe, { ...facts.launchRecipe, claudeCenter: 'team' })
  })
}

test('an already-alive target at entry cannot be credited with an account resume', async () => {
  const store = {
    resolve: () => facts,
    updateProcessState: () => assert.fail('no process write for an existing runtime'),
    updateLaunchRecipe: () => assert.fail('no account write for an existing runtime'),
  }
  const wake = createDaemonWakeCore({ store, processAlive: async () => true,
    resumeSession: async () => assert.fail('no launch for an existing runtime') })
  const result = await wake({ fleet_id: facts.fleetId })
  assert.equal(result.alreadyAlive, true)
  assert.throws(() => recordWakeClaudeCenter({ store, mintId: facts.mintId, center: 'team', result }), /did not occur/)
})

test('a failed launch cannot claim a runtime that appears during the retry delay', async () => {
  let launches = 0
  let ready = false
  const refused = Object.assign(new Error('second launch refused'), { code: 'cap-refused' })
  const wake = createDaemonWakeCore({
    store: { resolve: () => facts, updateProcessState: () => assert.fail('a failed launch cannot write process state') },
    processAlive: async () => ready,
    resumeSession: async () => { launches += 1; throw launches === 1 ? new Error('launch failed') : refused },
    retryPolicy: () => ({ attempts: 6 }),
    sleep: async () => { ready = true },
  })
  await assert.rejects(wake({ fleet_id: facts.fleetId, wait_until_complete: true }), error => error === refused)
  assert.equal(launches, 2)
})
