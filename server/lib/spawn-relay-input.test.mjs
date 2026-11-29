import assert from 'node:assert/strict'
import test from 'node:test'

import { inheritedMintPlace, normalizeSpawnRelayInput } from './spawn-relay-input.mjs'

// A successor minted to take over a seat, with neither cwd nor project named:
// the daemon refused it ("Mint requires cwd or project") after the seat's name
// had already moved to its shell row (todd's handoff of writing-mgr, 2026-11-14).
const incumbent = { id: 'fleet:59f78f3d', metadata: { cwd: '/work/course', project: 'qtm285' }, labels: ['project:qtm285'] }

test('a routed mint naming neither cwd nor project runs where its anchor runs', () => {
  assert.deepEqual(inheritedMintPlace(incumbent, {}), { cwd: '/work/course', project: 'qtm285' })
  assert.deepEqual(inheritedMintPlace({ id: 'a', metadata: {}, labels: ['role:x', 'project:paper'] }, {}), { cwd: undefined, project: 'paper' })
})

test('an explicit cwd or project is never replaced', () => {
  assert.deepEqual(inheritedMintPlace(incumbent, { cwd: '/elsewhere' }), { cwd: '/elsewhere', project: undefined })
  assert.deepEqual(inheritedMintPlace(incumbent, { project: 'other' }), { cwd: undefined, project: 'other' })
  assert.deepEqual(inheritedMintPlace(null, {}), { cwd: undefined, project: undefined })
})

test('force is the mint\'s own flag, never a daemon model option', () => {
  const forced = normalizeSpawnRelayInput({ fresh: true, model: 'gpt-6', force: true })
  assert.equal(forced.force, true)
  assert.equal(forced.modelOptions.force, undefined)
  assert.equal(normalizeSpawnRelayInput({ fresh: true, model: 'gpt-6' }).force, false)
  assert.equal(normalizeSpawnRelayInput({ fresh: true, force: 'yes' }).force, false, 'only an explicit true forces')
})

test('machine is the mint\'s route, never a daemon model option', () => {
  const chosen = normalizeSpawnRelayInput({ fresh: true, model: 'gpt-6', machine: 'air:testing' })
  assert.equal(chosen.machine, 'air:testing')
  assert.equal(chosen.modelOptions.machine, undefined)
  assert.equal(normalizeSpawnRelayInput({ fresh: true }).machine, undefined)
})
