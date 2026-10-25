import test from 'node:test'
import assert from 'node:assert/strict'
import { createRestart } from './restart-core.mjs'

// A restart checks retirement before the kill, but the kill and the session
// inventory are awaited before the wake. An agent retired during those awaits
// must not be woken: the retirement is Skip killing it.
function harness() {
  const row = { mintId: 'm1', fleetId: 'fleet:one', friendlyName: 'deck-stability', processState: {} }
  let releaseKill
  const killPaused = new Promise(resolve => { releaseKill = resolve })
  const calls = []
  const restart = createRestart({
    store: { resolve: () => row },
    killSession: async args => { calls.push(['kill', args.mint_id]); await killPaused; return { ok: true } },
    listSessions: async () => ({ sessions: [] }),
    wakeMint: async () => { calls.push(['wake']); return { ok: true } },
  })
  return { row, releaseKill, calls, restart }
}

test('an agent retired while its kill is in flight is left hibernated, not woken', async () => {
  const { row, releaseKill, calls, restart } = harness()
  const pending = restart({ mint_id: 'm1', agent_id: 'fleet:one', tmux_session: 'fleet-deck-stability' })
  await new Promise(resolve => setImmediate(resolve))
  row.processState = { retired: true }       // Skip kills it while the kill is paused
  releaseKill()
  const result = await pending
  assert.deepEqual(calls, [['kill', 'm1']], 'the wake was never called')
  assert.equal(result.ok, false)
  assert.equal(result.retired_during_restart, true)
  assert.match(result.error, /^retired while restarting, so left hibernated: deck-stability is retired/)
})

test('an agent that stays alive is killed and woken, in that order', async () => {
  const { releaseKill, calls, restart } = harness()
  releaseKill()
  const result = await restart({ mint_id: 'm1', agent_id: 'fleet:one' })
  assert.deepEqual(calls, [['kill', 'm1'], ['wake']])
  assert.equal(result.ok, true)
})

test('an agent already retired is refused before the kill', async () => {
  const { row, calls, restart } = harness()
  row.processState = { retired: true }
  await assert.rejects(restart({ mint_id: 'm1' }), /deck-stability is retired/)
  assert.deepEqual(calls, [])
})
