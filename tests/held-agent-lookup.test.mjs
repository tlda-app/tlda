import assert from 'node:assert/strict'
import test from 'node:test'
import { createHeldAgentLookup } from '../src/fleet/held-agent-lookup.mjs'
import { agentDeltaRowsToHold } from '../src/fleet/agent-delta-held.mjs'

const tick = () => new Promise(r => setTimeout(r, 5))

function harness(held = []) {
  const agents = held.map(id => ({ id, friendly_name: id.slice(6) }))
  const requests = []
  const lookup = createHeldAgentLookup({
    isHeld: id => agents.some(a => a.id === id),
    fetchAgents: async ids => { requests.push(ids); return ids.map(id => ({ id, friendly_name: `name-of-${id.slice(6)}`, runtime_status: { kind: 'ai', status: 'hibernating' } })) },
    apply: rows => agents.push(...rows),
    delayMs: 1,
  })
  // The inbox's name for a partner: the held agent's name, else the bare ID.
  const nameOf = id => agents.find(a => a.id === id)?.friendly_name ?? id.replace('fleet:', '')
  return { agents, requests, lookup, nameOf }
}

test('an unheld hibernating partner resolves to its name after the lookup', async () => {
  const h = harness(['fleet:skip'])
  // The restart flood no longer adds it...
  assert.equal(agentDeltaRowsToHold([{ id: 'fleet:hib', runtime_status: { kind: 'ai', status: 'hibernating' } }], id => h.agents.some(a => a.id === id)).length, 0)
  assert.equal(h.nameOf('fleet:hib'), 'hib', 'before: a bare ID')
  // ...and the inbox asks for its thread partner.
  h.lookup(['fleet:hib', 'fleet:skip'])
  await tick()
  assert.equal(h.nameOf('fleet:hib'), 'name-of-hib')
  assert.deepEqual(h.requests, [['fleet:hib']], 'held agents are not looked up')
})

test('one lookup per batch, not one per row, and never twice for one ID', async () => {
  const h = harness()
  const rows = Array.from({ length: 40 }, (_, i) => `fleet:a${i % 10}`)   // 40 rows, 10 distinct participants
  for (const id of rows) h.lookup([id])
  h.lookup(rows)
  await tick()
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].length, 10)
  h.lookup(rows)
  await tick()
  assert.equal(h.requests.length, 1, 'already-fetched IDs are not asked again')
})

test('large batches are split, and a failed request can be asked again', async () => {
  const requests = []
  let fail = true
  const lookup = createHeldAgentLookup({
    isHeld: () => false,
    fetchAgents: async ids => { requests.push(ids.length); if (fail) throw new Error('down'); return [] },
    apply: () => {},
    delayMs: 1,
    chunk: 100,
  })
  lookup(Array.from({ length: 250 }, (_, i) => `fleet:x${i}`))
  await tick()
  assert.deepEqual(requests, [100, 100, 50])
  fail = false
  lookup(['fleet:x1'])
  await tick()
  assert.deepEqual(requests, [100, 100, 50, 1], 'an ID whose request failed is asked again')
})

test('an ID the server does not know is asked for once, not on every render', async () => {
  const requests = []
  const lookup = createHeldAgentLookup({
    isHeld: () => false,
    fetchAgents: async ids => { requests.push(ids); return [] },
    apply: () => {},
    delayMs: 1,
  })
  lookup(['fleet:gone'])
  await tick()
  lookup(['fleet:gone'])
  await tick()
  assert.deepEqual(requests, [['fleet:gone']])
})
