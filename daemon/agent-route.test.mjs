import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgentRouteResolver } from './agent-route.mjs'

// A mint binds its tmux session at launch; the session id arrives with the
// first observation after login.
const rows = new Map([
  ['fleet:launching', { daemonKey: 'example:testing', tmuxSession: 'fleet-launching', sessionId: null }],
  ['fleet:joined', { daemonKey: 'example:testing', tmuxSession: 'fleet-joined', sessionId: 'session-1', sessionKind: 'claude' }],
])
const resolve = createAgentRouteResolver({ permissionLedger: { get: id => rows.get(id) }, daemonKey: 'example:testing' })

test('a launched agent that has not logged in has a pane to capture', () => {
  assert.deepEqual(resolve({ agent_id: 'fleet:launching' }, { requireSession: false }), {
    agent_id: 'fleet:launching', session_id: null, tmux_session: 'fleet-launching', session_kind: null,
  })
})

test('routing that needs a session still refuses one without', () => {
  assert.throws(() => resolve({ agent_id: 'fleet:launching' }), /agent route unavailable for fleet:launching/)
  assert.equal(resolve({ agent_id: 'fleet:joined' }).session_id, 'session-1')
})
