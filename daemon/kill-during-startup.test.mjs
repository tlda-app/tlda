// A kill that lands while a mint is still starting. The server retires the
// identity and the daemon writes `retired` into the mint row (rpcAgentRetired)
// while the launch is still inside launchMintProcess -- an agy launch sits in
// its kickoff rendezvous for up to 150s. Three things must hold:
//
// - a session the launch went on to produce is stopped, not left running;
// - the launch reports the kill, not a launch fault of its own (an agy launch
//   whose pane vanished reports wake-settle-timeout, which reached the caller
//   as "mint failed" for an agent it had already killed, 2026-11-14);
// - the launch result does not erase the `retired` flag that refuses a wake.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MintStore } from './mint-store.mjs'
import { createDaemonMintCore } from './mint-core.mjs'

function harness(launchProcess) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-kill-during-startup-'))
  const store = new MintStore(join(dir, 'daemon-mints.sqlite'), { defaultEnvName: 'testing' })
  const terminated = []
  const bound = []
  const core = createDaemonMintCore({
    store,
    launchProcess: params => launchProcess(params, store),
    bindSeat: async facts => { bound.push(facts.mintId) },
    terminateRetiredLaunch: async ({ tmuxSession }) => { terminated.push(tmuxSession); return true },
  })
  return { store, core, terminated, bound, cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }) } }
}

const kill = store => store.setRetired(store.getByFleetId('fleet:killed').mintId, true)

test('killed after spawn, launch then returns: its session is stopped and the flag survives', async () => {
  const { store, core, terminated, bound, cleanup } = harness(async (params, s) => {
    await params.recordPreSpawnSession({ tmuxSession: 'fleet-killed-0ca0d934', daemonKey: 'example:testing' })
    kill(s)
    return { tmux_session: 'fleet-killed-0ca0d934', harness: 'agy', model: 'argon' }
  })
  try {
    await assert.rejects(
      core.mint({ mint_id: 'm1', fleet_id: 'fleet:killed', name: 'killed', request_seat: false }),
      error => error.code === 'retired-during-launch' && /session fleet-killed-0ca0d934 was stopped/.test(error.message),
    )
    assert.deepEqual(terminated, ['fleet-killed-0ca0d934'])
    assert.equal(store.get('m1').processState.retired, true, 'the launch result must not erase retired')
    assert.equal(store.get('m1').processState.harness, 'agy', 'the launch result is still recorded')
    assert.deepEqual(bound, [], 'a killed launch must not go on to bind a seat')
  } finally { cleanup() }
})

test('killed after spawn, launch then fails on the vanished pane: the failure is reported as the kill', async () => {
  const { core, terminated, cleanup } = harness(async (params, s) => {
    await params.recordPreSpawnSession({ tmuxSession: 'fleet-killed-0b4b', daemonKey: 'example:testing' })
    kill(s)
    throw new Error('agy kickoff not delivered: wake-settle-timeout')
  })
  try {
    await assert.rejects(
      core.mint({ mint_id: 'm2', fleet_id: 'fleet:killed', name: 'killed', request_seat: false }),
      error => error.code === 'retired-during-launch' && !/wake-settle-timeout/.test(error.message),
    )
    assert.deepEqual(terminated, ['fleet-killed-0b4b'], 'whatever session was recorded is stopped')
  } finally { cleanup() }
})

test('killed before spawn: nothing is spawned', async () => {
  let spawned = false
  const { core, terminated, cleanup } = harness(async (params, s) => {
    kill(s)
    await params.recordPreSpawnSession({ tmuxSession: 'fleet-killed', daemonKey: 'example:testing' })
    spawned = true
    return { tmux_session: 'fleet-killed' }
  })
  try {
    await assert.rejects(
      core.mint({ mint_id: 'm3', fleet_id: 'fleet:killed', name: 'killed', request_seat: false }),
      error => error.code === 'retired-during-launch' && /no session was recorded/.test(error.message),
    )
    assert.equal(spawned, false)
    assert.deepEqual(terminated, [])
  } finally { cleanup() }
})

test('a launch nobody killed is untouched', async () => {
  const { core, terminated, cleanup } = harness(async params => {
    await params.recordPreSpawnSession({ tmuxSession: 'fleet-alive', daemonKey: 'example:testing' })
    return { tmux_session: 'fleet-alive', harness: 'claude' }
  })
  try {
    const facts = await core.mint({ mint_id: 'm4', fleet_id: 'fleet:killed', name: 'alive', request_seat: false })
    assert.equal(facts.processState.tmux_session, 'fleet-alive')
    assert.equal(facts.processState.retired, undefined)
    assert.deepEqual(terminated, [])
  } finally { cleanup() }
})
