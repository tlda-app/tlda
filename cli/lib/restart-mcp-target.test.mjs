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
  const choice = restartMcpTarget('deck-stability', unjoinedNewest, [unjoinedNewest, unjoinedOlder, running])
  assert.deepEqual(choice, { target: running })
})

test('a resolved row that joined is used as given', () => {
  assert.deepEqual(restartMcpTarget('fleet:6c6d8ab9', running, []), { target: running })
})

test('no joined row is a permanent, specific refusal, not a retry', () => {
  const choice = restartMcpTarget('deck-stability', unjoinedNewest, [unjoinedNewest, unjoinedOlder])
  assert.match(choice.error, /no local agent named "deck-stability" has joined/)
  assert.match(choice.error, /8982d8b3-3294-4549-9f14-15b59acde660 \(never joined\)/)
})

test('two joined rows with the name are ambiguous and named', () => {
  const other = { mintId: 'm2', fleetId: 'fleet:other', envName: 'stable' }
  const choice = restartMcpTarget('deck-stability', unjoinedNewest, [running, other])
  assert.match(choice.error, /2 joined local agents are named "deck-stability" across environments testing, stable/)
})

test('an unknown name says so', () => {
  assert.deepEqual(restartMcpTarget('nobody', null, []), { error: 'no local agent found for "nobody"' })
})
