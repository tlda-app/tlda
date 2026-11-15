import test from 'node:test'
import assert from 'node:assert/strict'

import { agentModeCommand } from './tlda.mjs'

// Pins what the command asks the server for: the name resolves through the same
// filtered fleet-table read `dismiss` uses, then the existing interaction-mode
// route is read (no mode given) or written (a mode given). Every case asserts the
// exact calls made.

function makeWorld({ table, interactionMode = null }) {
  const calls = []
  const logs = []
  const exits = []
  const apiImpl = async (method, path, body) => {
    calls.push({ method, path, body })
    if (path.startsWith('/api/fleet-table')) return table
    if (path.endsWith('/interaction-mode')) {
      if (method === 'GET') return { ok: true, interactionMode }
      return { ok: true, interactionMode: { mode: body.mode, revision: 4, setBy: body.setBy, at: '2026-10-17T12:00:00.000Z' } }
    }
    throw new Error(`unexpected call: ${method} ${path}`)
  }
  const log = { error: m => logs.push(`error: ${m}`), log: m => logs.push(m) }
  return { calls, logs, exits, apiImpl, log, exitImpl: c => exits.push(c) }
}
const row = { id: 'fleet:abc12345', name: 'some-agent', status: 'awake' }
const summary = w => w.calls.map(c => `${c.method} ${c.path}${c.body ? ` ${JSON.stringify(c.body)}` : ''}`)

test('with no mode it reads the route and prints the recorded mode', async () => {
  const w = makeWorld({ table: { agents: [row] }, interactionMode: { mode: 'talk', revision: 3, setBy: 'tlda agent mode', at: '2026-10-17T11:00:00.000Z' } })
  const res = await agentModeCommand('some-agent', undefined, w)
  assert.equal(res.ok, true)
  assert.deepEqual(summary(w), [
    'GET /api/fleet-table?limit=500&filter=some-agent',
    'GET /api/fleet/agents/fleet%3Aabc12345/interaction-mode',
  ])
  assert.match(w.logs.join('\n'), /some-agent \(fleet:abc12345\): Let's talk \(talk\), revision 3/)
  assert.deepEqual(w.exits, [])
})

test('with no mode and none recorded it says so rather than naming a default', async () => {
  const w = makeWorld({ table: { agents: [row] }, interactionMode: null })
  const res = await agentModeCommand('some-agent', undefined, w)
  assert.equal(res.interactionMode, null)
  assert.match(w.logs.join('\n'), /no mode recorded on the server/)
})

test('with a mode it posts exactly that mode to the route and reports the stored state', async () => {
  const w = makeWorld({ table: { agents: [row] } })
  const res = await agentModeCommand('fleet:abc12345', 'look', w)
  assert.equal(res.ok, true)
  assert.deepEqual(summary(w), [
    'GET /api/fleet-table?limit=500&filter=fleet%3Aabc12345',
    'POST /api/fleet/agents/fleet%3Aabc12345/interaction-mode {"mode":"look","setBy":"tlda agent mode"}',
  ])
  assert.match(w.logs.join('\n'), /Go look \(look\), revision 4/)
  assert.match(w.logs.join('\n'), /claude, codex, muse, and agy/)
})

test('an unknown mode is refused before any call', async () => {
  const w = makeWorld({ table: { agents: [row] } })
  const res = await agentModeCommand('some-agent', 'admin', w)
  assert.equal(res.error, 'unknown-mode')
  assert.deepEqual(w.calls, [])
  assert.deepEqual(w.exits, [1])
})

test('an agent that is not found sets nothing', async () => {
  const w = makeWorld({ table: { agents: [] } })
  const res = await agentModeCommand('nobody', 'talk', w)
  assert.equal(res.error, 'agent-not-found')
  assert.deepEqual(summary(w), ['GET /api/fleet-table?limit=500&filter=nobody'])
  assert.deepEqual(w.exits, [1])
})

test('no name prints usage and calls nothing', async () => {
  const w = makeWorld({ table: { agents: [] } })
  const res = await agentModeCommand('', undefined, w)
  assert.equal(res.error, 'missing-name')
  assert.deepEqual(w.calls, [])
  assert.match(w.logs.join('\n'), /Usage: tlda agent mode <agent> \[talk\|look\|write\]/)
})
