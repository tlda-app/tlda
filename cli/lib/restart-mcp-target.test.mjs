// `tlda-dev restart-mcp deck-stability` hung for 15 minutes on 2026-10-25: the
// name resolved to the newest of three rows, a mint that never joined and has
// no fleet id, and the daemon refused it with "agent id required" on every
// retry. These are those three rows.
import test from 'node:test'
import assert from 'node:assert/strict'
import { restartMcpTarget } from './restart-mcp-target.mjs'

const running = { mintId: '0055c396-19e9-4eb0-9a4b-0eaa5d3626a3', fleetId: 'fleet:6c6d8ab9', envName: 'testing' }
const unjoinedNewest = { mintId: '8982d8b3-3294-4549-9f14-15b59acde660', fleetId: null, envName: 'testing' }
const unjoinedOlder = { mintId: 'a797a6d9-26f8-4c75-95cb-e01571c1c203', fleetId: null, envName: 'testing' }

test('the name restarts the agent that joined, not a newer mint that never did', () => {
  assert.deepEqual(restartMcpTarget('deck-stability', null, [unjoinedNewest, unjoinedOlder, running]), { target: running })
})

test('an exact mint or fleet id is used as given', () => {
  assert.deepEqual(restartMcpTarget(running.mintId, running, []), { target: running })
  assert.deepEqual(restartMcpTarget('fleet:6c6d8ab9', running, []), { target: running })
})

test('an exact id for a mint that never joined is refused, naming it', () => {
  assert.equal(restartMcpTarget(unjoinedNewest.mintId, unjoinedNewest, []).error,
    `local agent ${unjoinedNewest.mintId} never joined, so there is no fleet id to restart`)
})

test('two joined rows under one name are ambiguous, never silently picked', () => {
  const second = { mintId: 'b1c2', fleetId: 'fleet:second', envName: 'testing' }
  const choice = restartMcpTarget('deck-stability', null, [running, second, unjoinedNewest])
  assert.equal(choice.target, undefined)
  assert.match(choice.error, /^2 joined local agents are named "deck-stability": 0055c396-19e9-4eb0-9a4b-0eaa5d3626a3 \(fleet:6c6d8ab9\), b1c2 \(fleet:second\); restart one by its mint id or fleet id$/)
  const other = { ...second, envName: 'stable' }
  assert.match(restartMcpTarget('deck-stability', null, [running, other]).error, /across environments testing, stable/)
})

test('no joined row is a permanent, specific refusal, not a retry', () => {
  const choice = restartMcpTarget('deck-stability', null, [unjoinedNewest, unjoinedOlder])
  assert.match(choice.error, /no local agent named "deck-stability" has joined/)
  assert.match(choice.error, /8982d8b3-3294-4549-9f14-15b59acde660 \(never joined\)/)
})

test('an unknown name says so', () => {
  assert.deepEqual(restartMcpTarget('nobody', null, []), { error: 'no local agent found for "nobody"' })
})
