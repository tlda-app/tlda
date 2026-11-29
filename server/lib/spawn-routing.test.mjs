import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveSpawnMachine, mintableProjects } from './spawn-routing.mjs'

const daemonConnections = (entries = [['mini', 'testing'], ['air', 'testing']]) =>
  new Map(entries.map(([machine, env]) => [`${machine}:${env}`, { _machineId: machine, _envName: env }]))
const noPrefs = { getFleetPref: async () => null }

test('mint choices exclude archived, unbound and other-machine or other-environment projects', () => {
  const projects = [{ name: 'live' }, { name: 'old', archived: true }, { name: 'unbound' }, { name: 'elsewhere' }, { name: 'other-env' }]
  const bindings = [
    { project: 'live', daemonKey: 'one:testing' }, { project: 'old', daemonKey: 'one:testing' },
    { project: 'elsewhere', daemonKey: 'two:testing' }, { project: 'other-env', daemonKey: 'one:preview' },
  ]
  assert.deepEqual(mintableProjects(projects, bindings, { machine_id: 'one', env_name: 'testing' }), [{ name: 'live' }])
  assert.deepEqual(mintableProjects(projects, bindings, { machine_id: 'two', env_name: 'testing' }), [{ name: 'elsewhere' }])
})

test('a caller with a route mints to its own machine with two daemons connected', async () => {
  const route = await resolveSpawnMachine({
    caller: { id: 'fleet:minter', human: false, route_daemon_key: 'mini:testing' },
    fresh: true,
    fleetStore: noPrefs,
    daemonConnections: daemonConnections(),
  })
  assert.equal(route.machine_id, 'mini')
  assert.equal(route.env_name, 'testing')
  assert.equal(route.source, 'agent-own-machine')
})

test('a legacy caller carrying machine_id still routes (plain-object compat)', async () => {
  const route = await resolveSpawnMachine({
    caller: { id: 'fleet:legacy', human: false, machine_id: 'air', env_name: 'testing' },
    fresh: true,
    fleetStore: noPrefs,
    daemonConnections: daemonConnections(),
  })
  assert.equal(route.machine_id, 'air')
  assert.equal(route.env_name, 'testing')
  assert.equal(route.source, 'agent-own-machine')
})

test('a wake routes to the target route with two daemons connected', async () => {
  const route = await resolveSpawnMachine({
    caller: { id: 'fleet:minter', human: false },
    targetAgent: { id: 'fleet:sleeper', route_daemon_key: 'air:testing' },
    respawn: true,
    fleetStore: noPrefs,
    daemonConnections: daemonConnections(),
  })
  assert.equal(route.machine_id, 'air')
  assert.equal(route.env_name, 'testing')
  assert.equal(route.source, 'target-agent-machine')
})

test('a routeless caller with two daemons fails offering the choice it knows', async () => {
  await assert.rejects(
    () => resolveSpawnMachine({
      caller: { id: 'fleet:noroute', human: false },
      fresh: true,
      fleetStore: noPrefs,
      daemonConnections: daemonConnections(),
    }),
    /spawn_machine_id to one of: mini:testing, air:testing.*tlda agent set-mint-machine fleet:noroute/,
  )
})

test('a human with a route takes the same own-machine path (no special-casing)', async () => {
  const route = await resolveSpawnMachine({
    caller: { id: 'fleet:skip', human: true, route_daemon_key: 'mini:testing' },
    fresh: true,
    fleetStore: noPrefs,
    daemonConnections: daemonConnections(),
  })
  assert.equal(route.machine_id, 'mini')
  assert.equal(route.source, 'agent-own-machine')
})

test('a human without a route takes the same offered-choice failure', async () => {
  await assert.rejects(
    () => resolveSpawnMachine({
      caller: { id: 'fleet:skip', human: true },
      fresh: true,
      fleetStore: noPrefs,
      daemonConnections: daemonConnections(),
    }),
    /spawn_machine_id to one of: mini:testing, air:testing/,
  )
})

test('a sole connected daemon still revives an address-less seat', async () => {
  const route = await resolveSpawnMachine({
    caller: { id: 'fleet:minter', human: false },
    targetAgent: { id: 'fleet:sleeper' },
    respawn: true,
    fleetStore: noPrefs,
    daemonConnections: daemonConnections([['mini', 'testing']]),
  })
  assert.equal(route.machine_id, 'mini')
  assert.equal(route.source, 'target-agent-machine-defaulted')
})

test('a route pointing at a disconnected daemon fails naming the key', async () => {
  await assert.rejects(
    () => resolveSpawnMachine({
      caller: { id: 'fleet:minter', human: false, route_daemon_key: 'mini:testing' },
      fresh: true,
      fleetStore: noPrefs,
      daemonConnections: daemonConnections([['air', 'testing']]),
    }),
    /No fleet daemon connected for "mini:testing"/,
  )
})

// A fresh mint may name its machine: one of the connected daemons, nothing else.
test('a named machine routes a fresh mint there, over the own-machine default and a configured pref', async () => {
  const route = await resolveSpawnMachine({
    caller: { id: 'fleet:minter', human: false, route_daemon_key: 'mini:testing' },
    fresh: true,
    machine: 'air:testing',
    fleetStore: { getFleetPref: async () => 'mini:testing' },
    daemonConnections: daemonConnections(),
  })
  assert.deepEqual(route, { machine_id: 'air', env_name: 'testing', source: 'caller-selected-machine' })
})

test('a named machine may be a bare machine id only one connected daemon carries', async () => {
  const route = await resolveSpawnMachine({
    caller: { id: 'fleet:minter', human: false, route_daemon_key: 'mini:testing' },
    fresh: true,
    machine: 'air',
    fleetStore: noPrefs,
    daemonConnections: daemonConnections(),
  })
  assert.deepEqual(route, { machine_id: 'air', env_name: 'testing', source: 'caller-selected-machine' })
})

test('an unknown or disconnected named machine is refused with the connected list', async () => {
  for (const machine of ['nowhere:testing', 'air:preview', 'studio']) {
    await assert.rejects(
      () => resolveSpawnMachine({
        caller: { id: 'fleet:minter', human: false, route_daemon_key: 'mini:testing' },
        fresh: true,
        machine,
        fleetStore: noPrefs,
        daemonConnections: daemonConnections(),
      }),
      new RegExp(`machine "${machine}" is not a connected daemon — connected: mini:testing, air:testing$`),
    )
  }
})

test('a bare machine id carried by two connected daemons is refused naming both', async () => {
  await assert.rejects(
    () => resolveSpawnMachine({
      caller: { id: 'fleet:minter', human: false },
      fresh: true,
      machine: 'air',
      fleetStore: noPrefs,
      daemonConnections: daemonConnections([['air', 'testing'], ['air', 'preview']]),
    }),
    /machine "air" names 2 connected daemons \(air:testing, air:preview\)/,
  )
})

test('a named machine does not move a wake: it goes where its agent lives', async () => {
  await assert.rejects(
    () => resolveSpawnMachine({
      caller: { id: 'fleet:minter', human: false },
      targetAgent: { id: 'fleet:sleeper', route_daemon_key: 'air:testing' },
      respawn: true,
      machine: 'mini:testing',
      fleetStore: noPrefs,
      daemonConnections: daemonConnections(),
    }),
    /machine selects where a fresh mint launches/,
  )
})

test('an omitted machine keeps the usual route', async () => {
  for (const machine of [undefined, null, '']) {
    const route = await resolveSpawnMachine({
      caller: { id: 'fleet:minter', human: false, route_daemon_key: 'mini:testing' },
      fresh: true,
      machine,
      fleetStore: noPrefs,
      daemonConnections: daemonConnections(),
    })
    assert.deepEqual(route, { machine_id: 'mini', env_name: 'testing', source: 'agent-own-machine' })
  }
})
