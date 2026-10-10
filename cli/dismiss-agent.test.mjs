import test from 'node:test'
import assert from 'node:assert/strict'

import { dismissAgent } from './tlda.mjs'

// Pins the RESOLUTION SOURCE, not just the flow: dismiss resolves through the
// filtered fleet-table read, because `/api/state` carries one uncursored page
// of the live roster and a record beyond it reported "No agent found" for a
// real agent (measured 2026-10-10 on a pending mint). Every case asserts the
// URL dismiss asked for and the exact follow-up calls it made.

function makeWorld({ table }) {
  const calls = []
  const logs = []
  const exits = []
  const apiImpl = async (method, path, body) => {
    calls.push({ method, path, body })
    if (path.startsWith('/api/fleet-table')) return table
    if (path === '/api/kill-session') return { already_unavailable: true }
    if (path.endsWith('/mark-dead')) return {}
    throw new Error(`unexpected call: ${method} ${path}`)
  }
  const log = { error: m => logs.push(`error: ${m}`), log: m => logs.push(m) }
  return { calls, logs, exits, apiImpl, log, exitImpl: c => exits.push(c) }
}

test('resolves a never-logged-in mint the alive pages never carried', async () => {
  const w = makeWorld({
    table: { agents: [{ id: 'fleet:38985525', name: 'history-extract-1009', status: 'hibernating', pending: true }] },
  })
  const res = await dismissAgent('history-extract-1009', w)
  assert.equal(res.ok, true)
  assert.equal(res.agent.id, 'fleet:38985525')
  assert.deepEqual(w.calls.map(c => `${c.method} ${c.path}${c.body ? ` ${JSON.stringify(c.body)}` : ''}`), [
    'GET /api/fleet-table?limit=500&filter=history-extract-1009',
    'POST /api/kill-session {"agent":"fleet:38985525"}',
    'POST /api/agents/fleet%3A38985525/mark-dead {"actor":"tlda-agent-dismiss"}',
  ])
  assert.deepEqual(w.exits, [])
  assert.match(w.logs.join('\n'), /Dismissed history-extract-1009 \(fleet:38985525\)/)
})

test('an id lookup asks the same filtered read', async () => {
  const w = makeWorld({ table: { agents: [{ id: 'fleet:38985525', name: 'history-extract-1009', status: 'hibernating' }] } })
  const res = await dismissAgent('fleet:38985525', w)
  assert.equal(res.ok, true)
  assert.equal(w.calls[0].path, '/api/fleet-table?limit=500&filter=fleet%3A38985525')
})

test('a dead row short-circuits before any kill', async () => {
  const w = makeWorld({ table: { agents: [{ id: 'fleet:dead1', name: 'retired-agent', status: 'dead' }] } })
  const res = await dismissAgent('retired-agent', w)
  assert.equal(res.ok, true)
  assert.equal(res.already, true)
  assert.equal(w.calls.length, 1)
  assert.match(w.logs.join('\n'), /retired-agent is already dismissed\./)
})

test('not found, nothing known: the plain message survives', async () => {
  const w = makeWorld({ table: { agents: [], resolved_elsewhere: [] } })
  const res = await dismissAgent('no-such-agent', w)
  assert.equal(res.ok, false)
  assert.equal(res.error, 'agent-not-found')
  assert.deepEqual(w.logs, ['error: No agent found for "no-such-agent".'])
  assert.deepEqual(w.exits, [1])
})

test('not found but store-known: the message carries the known ids', async () => {
  const w = makeWorld({
    table: { agents: [], resolved_elsewhere: [{ token: 'class-reliability-two', ids: ['fleet:a3f06936'] }] },
  })
  const res = await dismissAgent('class-reliability-two', w)
  assert.equal(res.ok, false)
  assert.match(w.logs.join('\n'), /known to the store as fleet:a3f06936, but it has no roster row to act on/)
  assert.deepEqual(w.exits, [1])
})

test('multiple live matches refuse loudly, listing ids', async () => {
  const w = makeWorld({
    table: {
      agents: [
        { id: 'fleet:one', name: 'twin', status: 'awake' },
        { id: 'fleet:two', name: 'twin', status: 'hibernating' },
      ],
    },
  })
  await assert.rejects(() => dismissAgent('twin', w), /Multiple friendly-name agents matched/)
  assert.deepEqual(w.calls.map(c => `${c.method} ${c.path}`), ['GET /api/fleet-table?limit=500&filter=twin'])
})
