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

test('large batches are split, and a failed request is retried', async () => {
  const requests = []
  let fail = true
  const lookup = createHeldAgentLookup({
    isHeld: () => false,
    fetchAgents: async ids => { requests.push(ids.length); if (fail) { fail = false; throw new Error('down') } return [] },
    apply: () => {},
    delayMs: 1,
    chunk: 100,
    backoffMs: [5],
  })
  lookup(Array.from({ length: 250 }, (_, i) => `fleet:x${i}`))
  await new Promise(r => setTimeout(r, 40))
  assert.deepEqual(requests, [100, 100, 50, 100], 'the failed batch of 100 is retried after its backoff')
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

// A scheduler the test runs by hand, recording each delay.
function manual() {
  const queue = []
  const schedule = (fn, ms) => { queue.push({ fn, ms }); return queue.length }
  const runNext = async () => { const job = queue.shift(); await job.fn(); return job.ms }
  return { queue, schedule, runNext }
}

test('a failed lookup is retried with backoff, stops, and retries again on reset', async () => {
  const clock = manual()
  let failures = 4
  const calls = []
  const applied = []
  const lookup = createHeldAgentLookup({
    isHeld: () => false,
    fetchAgents: async ids => { calls.push(ids); if (failures-- > 0) throw new Error('down'); return ids.map(id => ({ id })) },
    apply: rows => applied.push(...rows.map(r => r.id)),
    schedule: clock.schedule, delayMs: 1,
  })
  lookup(['fleet:a'])
  const delays = []
  while (clock.queue.length) delays.push(await clock.runNext())
  assert.deepEqual(delays, [1, 2000, 1, 10000, 1, 30000, 1], 'first try, then 2 s, 10 s and 30 s, then it stops')
  assert.equal(calls.length, 4)
  assert.deepEqual(applied, [])
  lookup(['fleet:a'])
  assert.equal(clock.queue.length, 0, 'a stopped ID is not re-asked by a render')
  lookup.reset()                       // reconnect
  while (clock.queue.length) await clock.runNext()
  assert.deepEqual(applied, ['fleet:a'])
})

test('a lookup answer never overwrites what the socket said while it was out', async () => {
  const held = new Set()
  const applied = []
  let release
  const lookup = createHeldAgentLookup({
    isHeld: id => held.has(id),
    fetchAgents: ids => new Promise(resolve => { release = () => resolve(ids.map(id => ({ id, v: 'lookup' }))) }),
    apply: rows => { for (const r of rows) { held.add(r.id); applied.push(`${r.id}:${r.v}`) } },
    schedule: (fn) => { queueMicrotask(fn); return 1 }, delayMs: 0,
  })
  lookup(['fleet:changed', 'fleet:removed', 'fleet:now-held', 'fleet:plain'])
  await new Promise(r => setTimeout(r, 0))   // request is out
  lookup.noteDelta(['fleet:changed', 'fleet:now-held'], ['fleet:removed'])
  held.add('fleet:now-held')                  // the socket's newer row landed
  release()
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(applied, ['fleet:plain:lookup'], 'only the untouched, unheld agent takes the lookup row')
  // The changed one is asked again for its current state; the removed one is not.
  release()
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(applied, ['fleet:plain:lookup', 'fleet:changed:lookup'])
})

test('an agent that leaves the store after a lookup is looked up again', async () => {
  const held = new Set()
  const calls = []
  const lookup = createHeldAgentLookup({
    isHeld: id => held.has(id),
    fetchAgents: async ids => { calls.push(ids); return ids.map(id => ({ id })) },
    apply: rows => rows.forEach(r => held.add(r.id)),
    delayMs: 1,
  })
  lookup(['fleet:a'])
  await tick()
  held.delete('fleet:a')            // e.g. a full agent reset replaced the store
  lookup(['fleet:a'])
  await tick()
  assert.deepEqual(calls, [['fleet:a'], ['fleet:a']])
})

test('an ID removed before its request goes out is not stuck', async () => {
  const calls = []
  const lookup = createHeldAgentLookup({ isHeld: () => false, fetchAgents: async ids => { calls.push(ids); return ids.map(id => ({ id })) }, apply: () => {}, delayMs: 20 })
  lookup(['fleet:a'])
  lookup.noteDelta([], ['fleet:a'])     // removed while still pending
  await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(calls, [], 'a removed agent is not fetched')
  lookup(['fleet:a'])
  await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(calls, [['fleet:a']], 'and can be asked for again later')
})

test('an answer sent before a reset is dropped, and the agent asked for again', async () => {
  const held = new Set()
  const applied = []
  const answers = []
  const lookup = createHeldAgentLookup({
    isHeld: id => held.has(id),
    fetchAgents: ids => new Promise(resolve => answers.push(version => resolve(ids.map(id => ({ id, v: version }))))),
    apply: rows => rows.forEach(r => { held.add(r.id); applied.push(`${r.id}:${r.v}`) }),
    schedule: fn => { queueMicrotask(fn); return 1 }, delayMs: 0,
  })
  lookup(['fleet:a'])
  await new Promise(r => setTimeout(r, 0))        // request 1 is out
  lookup.reset()                                  // updateAgents replaced the store; fleet:a is not in it
  answers[0]('pre-reset')                         // the old answer arrives
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(applied, [], 'the pre-reset row is not admitted')
  assert.equal(answers.length, 2, 'fleet:a is asked for again in the new epoch')
  answers[1]('current')
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(applied, ['fleet:a:current'])
})

test('a reset and a removal while a request is out: the removed agent is not refetched', async () => {
  const held = new Set()
  const applied = []
  const answers = []
  const lookup = createHeldAgentLookup({
    isHeld: id => held.has(id),
    fetchAgents: ids => new Promise(resolve => answers.push(() => resolve(ids.map(id => ({ id }))))),
    apply: rows => rows.forEach(r => { held.add(r.id); applied.push(r.id) }),
    schedule: fn => { queueMicrotask(fn); return 1 }, delayMs: 0,
  })
  lookup(['fleet:gone', 'fleet:kept'])
  await new Promise(r => setTimeout(r, 0))        // request out
  lookup.reset()
  lookup.noteDelta([], ['fleet:gone'])            // the socket removes one of them
  answers[0]()                                    // the pre-reset answer arrives
  await new Promise(r => setTimeout(r, 0))
  assert.equal(answers.length, 2, 'the kept agent is asked for again')
  answers[1]()
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(applied, ['fleet:kept'], 'the removed agent is neither applied nor refetched')
})
