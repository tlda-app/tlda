import test from 'node:test'
import assert from 'node:assert/strict'
import { restartPreflight, retiredRefusal } from './retired-refusal.mjs'

// rpcRestart runs this before it kills a session; its wake goes straight to
// wakeMint, which does not check retirement, so this is the boundary that keeps
// an agent Skip killed from coming back through a restart.
const store = rows => ({ resolve: id => rows[id] || null })
const dead = { mintId: 'm-dead', fleetId: 'fleet:dead', friendlyName: 'old-writer', processState: { retired: true } }
const live = { mintId: 'm-live', fleetId: 'fleet:live', friendlyName: 'deck-stability', processState: {} }

test('a restart of a retired agent is refused before anything is killed', () => {
  for (const params of [{ mint_id: 'm-dead' }, { agent_id: 'fleet:dead' }]) {
    assert.throws(() => restartPreflight({ store: store({ 'm-dead': dead, 'fleet:dead': dead }), params }),
      /^Error: old-writer is retired: the server marked this identity dead, so it does not get a process\. Reanimate it first/)
  }
})

test('a living agent passes, and an unnamed restart is refused as before', () => {
  assert.equal(restartPreflight({ store: store({ 'm-live': live }), params: { mint_id: 'm-live', agent_id: 'fleet:live' } }).facts, live)
  assert.throws(() => restartPreflight({ store: store({}), params: {} }), /restart requires agent_id or mint_id/)
})

test('the wake and the restart give the same refusal', () => {
  assert.equal(retiredRefusal(live, 'x'), null)
  assert.match(retiredRefusal(dead, 'm-dead').message, /old-writer is retired/)
})
