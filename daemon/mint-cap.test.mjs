import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgentCapGate, NO_CAP } from './agent-cap.mjs'
import { createDaemonMintCore } from './mint-core.mjs'
import { MintStore } from './mint-store.mjs'

test('a genuinely in-flight mint holds the slot; a refused mint never requests a seat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-mint-cap-'))
  const store = new MintStore(join(dir, 'mint.sqlite'), { defaultEnvName: 'testing' })
  let runtimeNames = []
  const gate = createAgentCapGate({ readCap: () => 1, probe: async () => ({ probed: true, names: runtimeNames }) })
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let seats = 0
  let launches = 0
  const core = createDaemonMintCore({
    store,
    onBeforeLaunch: launch => gate.reserve('mint', launch),
    launchProcess: async params => {
      launches++
      await params.recordPreSpawnSession({ tmuxSession: 'fleet-waiting', daemonKey: 'example:testing' })
      started.resolve()
      await finish.promise
      runtimeNames = ['fleet-waiting']
      return { tmux_session: 'fleet-waiting', session_id: 'observed' }
    },
    requestSeat: async () => { seats++; return { fleet_id: 'fleet:example' } },
    bindSeat: async () => {},
  })
  const first = core.mint({ mint_id: 'first', name: 'waiting' })
  try {
    await started.promise
    await assert.rejects(core.mint({ mint_id: 'second', name: 'refused' }), /mint waiting \[fleet-waiting\]/)
    assert.equal(launches, 1)
    assert.equal(seats, 1, 'the refused call starts neither parallel action')
    finish.resolve()
    const joined = await first
    assert.ok(joined.joinedAt)
    runtimeNames = [] // The observed runtime has now exited.
    const slot = await gate.reserve('mint', { name: 'next' })
    slot.release()
  } finally {
    finish.resolve()
    await first
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('delayed exec keeps the slot counted until the pending mint is visible to the census', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-mint-cap-delayed-exec-'))
  const store = new MintStore(join(dir, 'mint.sqlite'), { defaultEnvName: 'testing' })
  let runtimeNames = []
  const waiting = Promise.withResolvers()
  const exec = Promise.withResolvers()
  const gate = createAgentCapGate({
    readCap: () => 1,
    probe: async () => ({ probed: true, names: runtimeNames }),
    sleep: async () => { waiting.resolve(); await exec.promise },
  })
  const core = createDaemonMintCore({
    store,
    onBeforeLaunch: launch => gate.reserve('mint', launch),
    launchProcess: async params => {
      await params.recordPreSpawnSession({ tmuxSession: 'fleet-delayed', daemonKey: 'example:testing' })
      // tmux created a shell and accepted Enter, but exec has not happened.
      return { tmux_session: 'fleet-delayed' }
    },
    bindSeat: async () => {},
  })
  let returned = false
  const mint = core.mint({ mint_id: 'delayed', fleet_id: 'fleet:delayed', name: 'delayed' })
    .then(facts => { returned = true; return facts })
  try {
    const phase = await Promise.race([waiting.promise.then(() => 'waiting'), mint.then(() => 'returned')])
    assert.equal(phase, 'waiting', 'the mint must reach census observation before it returns')
    assert.equal(returned, false, 'pending identity cannot release the slot before exec is observed')
    await assert.rejects(gate.reserve('wake'), /In-flight launches: mint delayed \[fleet-delayed\]/)
    runtimeNames = ['fleet-delayed']
    exec.resolve()
    const pending = await mint
    assert.equal(pending.joinedAt, null, 'runtime visibility does not wait for identity join')
    await assert.rejects(gate.reserve('wake'), error => {
      assert.match(error.message, /1 slot occupied/)
      assert.match(error.message, /Runtime sessions: fleet-delayed/)
      assert.match(error.message, /In-flight launches: \(none\)/)
      return true
    })
  } finally {
    runtimeNames = ['fleet-delayed']
    exec.resolve()
    await mint
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mint failure and a terminal pending-identity result both release; runtime reuse does not reserve', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-mint-cap-terminal-'))
  const store = new MintStore(join(dir, 'mint.sqlite'), { defaultEnvName: 'testing' })
  let reservations = 0
  let releases = 0
  let fail = true
  const core = createDaemonMintCore({
    store,
    onBeforeLaunch: () => { reservations++; return { release: () => { releases++ } } },
    launchProcess: async () => {
      if (fail) throw new Error('launch failed')
      return { tmux_session: 'fleet-pending' }
    },
    processAlive: async () => true,
    bindSeat: async () => {},
  })
  try {
    await assert.rejects(core.mint({ mint_id: 'failed', request_seat: false }), /launch failed/)
    assert.equal(releases, 1)
    fail = false
    const pending = await core.mint({ mint_id: 'pending', fleet_id: 'fleet:pending' })
    assert.equal(pending.joinedAt, null)
    assert.equal(releases, 2)
    await core.mint({ mint_id: 'pending', fleet_id: 'fleet:pending' })
    assert.equal(reservations, 2, 'reusing a live runtime takes no launch slot')
    assert.equal(releases, 2)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('seat rejection cannot release a delayed launch; a surviving runtime must be counted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-mint-cap-seat-error-'))
  const store = new MintStore(join(dir, 'mint.sqlite'), { defaultEnvName: 'testing' })
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let names = []
  let returned = false
  const gate = createAgentCapGate({
    readCap: () => 1, probe: async () => ({ probed: true, names }),
    // Before delayed creation completes, a pane probe can truthfully see
    // nothing. That must not authorize release while the launch is still live.
    terminate: async () => ({ confirmedGone: true }),
  })
  const core = createDaemonMintCore({
    store,
    onBeforeLaunch: launch => gate.reserve('mint', launch),
    launchProcess: async params => {
      await params.recordPreSpawnSession({ tmuxSession: 'fleet-late', daemonKey: 'example:testing' })
      params.onBeforeProcessStart({ tmuxSession: 'fleet-late' })
      started.resolve()
      await finish.promise
      names = ['fleet-late']
      return { tmux_session: 'fleet-late' }
    },
    requestSeat: async () => { throw new Error('name is unavailable') },
    bindSeat: async () => {},
  })
  const first = core.mint({ mint_id: 'late', name: 'late', fail_if_not_fresh: true })
    .then(() => { returned = true; return null }, error => { returned = true; return error })
  try {
    await started.promise
    await new Promise(resolve => setImmediate(resolve))
    await assert.rejects(gate.reserve('mint', { name: 'B' }), /In-flight launches: mint late \[fleet-late\]/)
    assert.equal(returned, false, 'seat failure cannot finish the mint while launch A is executing')
    finish.resolve()
    assert.match((await first).message, /name is unavailable/)
    await assert.rejects(gate.reserve('mint', { name: 'B' }), /Runtime sessions: fleet-late/)
    names = []
    const next = await gate.reserve('mint', { name: 'after-A-exits' })
    next.release()
  } finally {
    finish.resolve()
    await first
    await new Promise(resolve => setImmediate(resolve))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an uncapped seat failure keeps its original return behavior and never invokes termination', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-mint-no-cap-error-'))
  const store = new MintStore(join(dir, 'mint.sqlite'), { defaultEnvName: 'testing' })
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let probes = 0, terminations = 0
  const gate = createAgentCapGate({
    readCap: () => NO_CAP,
    probe: async () => { probes++; return { probed: true, names: [] } },
    terminate: async () => { terminations++; return { confirmedGone: true } },
  })
  const core = createDaemonMintCore({
    store,
    onBeforeLaunch: launch => gate.reserve('mint', launch),
    launchProcess: async params => {
      params.onBeforeProcessStart({ tmuxSession: 'fleet-uncapped' })
      started.resolve()
      await finish.promise
      return { tmux_session: 'fleet-uncapped' }
    },
    requestSeat: async () => { throw new Error('original uncapped seat failure') },
    bindSeat: async () => {},
  })
  const mint = core.mint({ mint_id: 'uncapped', fail_if_not_fresh: true }).then(() => null, error => error)
  try {
    await started.promise
    const outcome = await Promise.race([mint, new Promise(resolve => setImmediate(() => resolve(null)))])
    assert.match(outcome?.message || '', /original uncapped seat failure/, 'uncapped errors do not wait for the launch outcome')
    assert.equal(probes, 0)
    assert.equal(terminations, 0)
  } finally {
    finish.resolve()
    await mint
    await new Promise(resolve => setImmediate(resolve))
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
