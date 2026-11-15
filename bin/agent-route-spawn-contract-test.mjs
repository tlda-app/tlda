import assert from 'node:assert/strict'
import test from 'node:test'

import { bindAgentRoute } from '../agent-launch/route-binding.mjs'
import { daemonRoute } from '../daemon/delivery-policy.mjs'
import { normalizeSpawnRelayInput } from '../server/lib/spawn-relay-input.mjs'

test('launcher route publication reaches the server with daemon identity only', async () => {
  let published = null

  const result = await bindAgentRoute({
    agentId: 'fleet:route-test',
    daemonKey: 'box-a:testing',
    submit: async payload => {
      published = { type: 'agent-route', ...payload }
    },
  })

  assert.equal(result.bound, true)
  assert.deepEqual(published, {
    type: 'agent-route',
    agent_id: 'fleet:route-test',
    daemon_key: 'box-a:testing',
  })
  assert.equal(daemonRoute(published).kind, 'durable')
  for (const forbidden of ['session', 'sessionId', 'session_id', 'resume_id', 'terminal_capability']) {
    assert.equal(Object.hasOwn(published, forbidden), false)
  }
})

test('server spawn relay cannot select a daemon session', () => {
  const normalized = normalizeSpawnRelayInput({
    name: 'route-spawn',
    model: 'gpt',
    project: 'paper',
    cwd: '/tmp/project',
    permissionRequest: { profile: 'test' },
  })
  assert.equal(normalized.name, 'route-spawn')
  assert.equal(normalized.model, 'gpt')
  assert.equal(normalized.project, 'paper')

  assert.throws(
    () => normalizeSpawnRelayInput({ name: 'route-spawn', doc: 'paper' }),
    /rejected legacy "doc"; use project/,
  )

  for (const key of ['session', 'sessionId', 'session_id']) {
    assert.throws(
      () => normalizeSpawnRelayInput({ name: 'route-spawn', [key]: 'server-chosen-session' }),
      /spawn session selection belongs to the daemon/,
    )
  }
})

test('server spawn relay strips caller harness kind metadata from modelOptions', () => {
  const normalized = normalizeSpawnRelayInput({
    name: 'mittens-successor',
    fresh: true,
    model: 'luna',
    kind: 'codex',
    effort: 'high',
  })
  assert.deepEqual(normalized.modelOptions, { effort: 'high' })
  assert.equal(Object.hasOwn(normalized.modelOptions, 'kind'), false)
})
