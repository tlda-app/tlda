import test from 'node:test'
import assert from 'node:assert/strict'
import { cloudLoginRouteForAgent } from './cloud-login-route.mjs'

const machines = { 'claude-cloud-david': {}, 'claude-cloud-team': {} }
const joined = { metadata: { cloud_session_id: 'sess-1', cloud_machine: 'claude-cloud-team' } }
const route = key => ({ daemon_key: key, machine_id: key.split(':')[0], env_name: key.split(':')[1] })

test('a joined session logging in from its old machine resolves to the account it joined under', () => {
  // The ACK-loss replay defect: this rewrite happened on normal login but not
  // on replay, so an identical replayed login was compared raw against the
  // recorded route and refused, leaving its socket unbound.
  const resolved = cloudLoginRouteForAgent(route('claude-cloud-david:cloud'), joined, machines)
  assert.equal(resolved.daemon_key, 'claude-cloud-team:cloud')
  assert.equal(resolved.machine_id, 'claude-cloud-david', 'only the route key is rewritten')
})

test('a route already naming the account comes back unchanged', () => {
  const given = route('claude-cloud-team:cloud')
  assert.equal(cloudLoginRouteForAgent(given, joined, machines).daemon_key, 'claude-cloud-team:cloud')
})

test('the environment half of the route is preserved', () => {
  assert.equal(cloudLoginRouteForAgent(route('claude-cloud-david:preview'), joined, machines).daemon_key,
    'claude-cloud-team:preview')
})

test('a joined session cannot resolve a local machine route', () => {
  assert.throws(() => cloudLoginRouteForAgent(route('mini:testing'), joined, machines),
    /cannot log in through a local machine route/)
})

test('an agent that is not a joined cloud session is left alone', () => {
  for (const agent of [
    null,
    {},
    { metadata: {} },
    { metadata: { cloud_session_id: 'sess-1' } },                                  // no account
    { metadata: { cloud_session_id: 'sess-1', cloud_machine: 'not-configured' } },  // account not a cloud machine
    { metadata: { cloud_machine: 'claude-cloud-team' } },                           // never joined a session
  ]) {
    assert.equal(cloudLoginRouteForAgent(route('mini:testing'), agent, machines).daemon_key, 'mini:testing',
      JSON.stringify(agent))
  }
})

test('a route with no key is returned as it came', () => {
  for (const given of [null, undefined, {}, { daemon_key: null }]) {
    assert.equal(cloudLoginRouteForAgent(given, joined, machines), given)
  }
})

test('the extracted rewrite matches what normal login did inline before it', () => {
  // This function was lifted out of the login path so the replay branch could
  // use the same rule. Extraction must not change normal login, so it is
  // checked against a faithful copy of the inline code it replaced, taken from
  // server/unified-server.mjs at a41909bec.
  const inlineBefore = (routeProof, existing, cloudMachines) => {
    if (existing.metadata?.cloud_session_id && Object.hasOwn(cloudMachines || {}, existing.metadata.cloud_machine)) {
      const account = existing.metadata.cloud_machine
      const requestedMachine = routeProof.daemon_key.split(':')[0]
      if (!Object.hasOwn(cloudMachines, requestedMachine)) return { error: 'A joined cloud session cannot log in through a local machine route' }
      return { routeProof: { ...routeProof, daemon_key: `${account}:${routeProof.daemon_key.split(':')[1]}` } }
    }
    return { routeProof }
  }
  const agents = [
    joined,
    { metadata: { cloud_session_id: 'sess-1', cloud_machine: 'claude-cloud-david' } },
    { metadata: { cloud_session_id: 'sess-1', cloud_machine: 'not-configured' } },
    { metadata: { cloud_machine: 'claude-cloud-team' } },
    { metadata: {} },
  ]
  const keys = ['claude-cloud-david:cloud', 'claude-cloud-team:cloud', 'claude-cloud-david:preview', 'mini:testing']
  for (const agent of agents) {
    for (const key of keys) {
      const expected = inlineBefore(route(key), agent, machines)
      let actual
      try { actual = { routeProof: cloudLoginRouteForAgent(route(key), agent, machines) } }
      catch (error) { actual = { error: error.message } }
      assert.deepEqual(actual, expected, `${JSON.stringify(agent.metadata)} ${key}`)
    }
  }
})
