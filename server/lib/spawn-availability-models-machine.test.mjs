// The Mint panel's machine picker asks for a chosen daemon's models and seats,
// and needs the resolved daemon's full key to show which machine is the
// usual route. Omitted, the caller's usual route answers, as before.
import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveFreshSpawnAvailabilityModels } from './spawn-availability-models.mjs'
import { resolveSpawnMachine } from './spawn-routing.mjs'

const daemonConnections = new Map([['mini:testing', { _machineId: 'mini', _envName: 'testing' }], ['air:testing', { _machineId: 'air', _envName: 'testing' }]])
const fleetStore = {
  getAgent: async id => ({ id, human: true, route_daemon_key: 'mini:testing' }),
  getFleetPref: async () => null,
}

function ask(machine) {
  const asked = []
  return resolveFreshSpawnAvailabilityModels({
    userId: 'fleet:reader',
    machine,
    fleetStore,
    daemonConnections,
    resolveSpawnMachine,
    sendDaemonEphemeral: async (machineId, op, params) => {
      asked.push({ machineId, op, env: params.daemon_env_name })
      return { ok: true, machine: machineId, models: [] }
    },
  }).then(result => ({ result, asked }))
}

test('a chosen machine is the daemon asked, and its full key comes back', async () => {
  const { result, asked } = await ask('air:testing')
  assert.deepEqual(asked, [{ machineId: 'air', op: 'spawn-availability', env: 'testing' }])
  assert.equal(result.daemon_key, 'air:testing')
  assert.equal(result.route, 'caller-selected-machine')
})

test('omitted, the usual route is asked and its full key comes back', async () => {
  const { result, asked } = await ask(null)
  assert.deepEqual(asked, [{ machineId: 'mini', op: 'spawn-availability', env: 'testing' }])
  assert.equal(result.daemon_key, 'mini:testing')
  assert.equal(result.route, 'agent-own-machine')
})

test('an unconnected chosen machine answers the refusal with the connected list', async () => {
  const { result, asked } = await ask('studio:testing')
  assert.equal(asked.length, 0)
  assert.equal(result.ok, false)
  assert.match(result.error, /machine "studio:testing" is not a connected daemon — connected: mini:testing, air:testing/)
})

test('the browser reads the resolved daemon key from the availability reply', async () => {
  const { spawnModelsFromCapabilitiesResponse } = await import('../../shared/spawn-model-options.mjs')
  assert.equal(spawnModelsFromCapabilitiesResponse({ ok: true, machine_id: 'air', daemon_key: 'air:testing', capabilities: {} }).daemonKey, 'air:testing')
  assert.equal(spawnModelsFromCapabilitiesResponse({ ok: false, machine_id: 'air', daemon_key: 'air:testing', error: 'x' }).daemonKey, 'air:testing')
})
