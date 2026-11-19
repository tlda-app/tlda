import assert from 'node:assert/strict'
import test from 'node:test'
import { workingAgentLookup, reportWorkingAgentLookup } from './build-card-recipients.mjs'
import { createDaemonRpcSender } from './spawn-launch-rpc.mjs'
import { createMachineRpc } from '../../daemon/machine-rpc.mjs'

const awake = (id, route = 'machine:testing', extra = {}) => ({ id, route_daemon_key: route, runtime_status: { kind: 'ai', status: 'awake' }, ...extra })
const store = agents => ({ getAliveAgents: async () => agents })
const match = agentId => ({ agentId, outcome: 'match' })
const nonmatch = agentId => ({ agentId, outcome: 'nonmatch' })

test('current structured runtime and exact routes select candidates without server cwd or birth metadata', async () => {
  const agents = [awake('fleet:yes'), awake('fleet:elsewhere'),
    awake('fleet:asleep', 'machine:testing', { runtime_status: { kind: 'ai', status: 'hibernating' } }),
    awake('fleet:dead', 'machine:testing', { dead: true }),
    awake('fleet:human', 'machine:testing', { human: true, runtime_status: { kind: 'human', status: 'here' } }),
    awake('fleet:no-route', null),
    awake('fleet:birth', 'second:testing', { metadata: { project: 'paper' }, labels: ['paper'] })]
  const calls = []
  const result = await workingAgentLookup(store(agents), 'paper', async (key, op, params, options) => {
    calls.push({ key, op, params, options })
    return { outcomes: params.agent_ids.map(id => id === 'fleet:yes' ? match(id) : nonmatch(id)) }
  })
  assert.deepEqual(result.agentIds, ['fleet:yes'])
  assert.equal(result.incomplete.length, 1)
  assert.equal(result.incomplete[0].agentId, 'fleet:no-route')
  assert.deepEqual(calls.map(call => call.params.agent_ids), [['fleet:yes', 'fleet:elsewhere'], ['fleet:birth']])
  assert.ok(calls.every(call => call.op === 'project-working-agents' && call.options.timeoutMs === 5000))
})

test('zero eligible candidates is complete and makes no daemon request; failed roster is incomplete', async () => {
  const send = () => assert.fail('unexpected RPC')
  const empty = await workingAgentLookup(store([]), 'paper', send)
  assert.deepEqual(empty.agentIds, [])
  assert.deepEqual(empty.incomplete, [])
  const failed = await workingAgentLookup({ getAliveAgents: async () => { throw new Error('store closed') } }, 'paper', send)
  assert.match(failed.incomplete[0].reason, /store closed/)
  const malformed = await workingAgentLookup(store({}), 'paper', send)
  assert.match(malformed.incomplete[0].reason, /invalid fleet roster/)
})

test('groups start concurrently and one failure retains the other group matches', async () => {
  const pending = new Map()
  const resultPromise = workingAgentLookup(store([awake('fleet:a', 'one:testing'), awake('fleet:b', 'two:testing')]), 'paper',
    (key) => new Promise((resolve, reject) => pending.set(key, { resolve, reject })))
  await Promise.resolve()
  assert.equal(pending.size, 2)
  pending.get('one:testing').resolve({ outcomes: [match('fleet:a')] })
  pending.get('two:testing').reject(new Error('daemon disconnected'))
  const result = await resultPromise
  assert.deepEqual(result.agentIds, ['fleet:a'])
  assert.match(result.incomplete[0].reason, /daemon disconnected/)
})

test('malformed, missing, duplicate, foreign and unresolved outcomes never become confirmed absence', async () => {
  const ids = ['good', 'missing', 'duplicate', 'invalid', 'unresolved'].map(id => `fleet:${id}`)
  const result = await workingAgentLookup(store(ids.map(id => awake(id))), 'paper', async () => ({ outcomes: [
    match(ids[0]), match(ids[2]), nonmatch(ids[2]), { agentId: ids[3], outcome: 'maybe' },
    { agentId: ids[4], outcome: 'unresolved', reason: 'directory-unavailable' }, match('fleet:foreign'),
  ] }))
  assert.deepEqual(result.agentIds, [ids[0]])
  assert.equal(result.incomplete.length, 5)
  for (const reply of [null, {}, { outcomes: 'not an array' }]) {
    const malformed = await workingAgentLookup(store([awake('fleet:a')]), 'paper', async () => reply)
    assert.deepEqual(malformed.agentIds, [])
    assert.equal(malformed.incomplete.length, 1)
  }
})

test('actual ephemeral transport expires a nonanswering daemon at 5000ms without retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pendingRpcs = new Map()
  const sent = []
  const sender = createDaemonRpcSender({ daemonConnections: new Map([['machine:testing', { readyState: 1, send: raw => sent.push(JSON.parse(raw)) }]]),
    daemonWelcomeSeenAt: new Map(), pendingRpcs })
  const promise = workingAgentLookup(store([awake('fleet:a')]), 'paper', sender.attempt)
  await Promise.resolve()
  assert.equal(sent.length, 1)
  assert.equal(pendingRpcs.size, 1)
  t.mock.timers.tick(4999)
  assert.equal(pendingRpcs.size, 1)
  t.mock.timers.tick(1)
  const result = await promise
  assert.match(result.incomplete[0].reason, /timeout after 5000ms/)
  assert.equal(pendingRpcs.size, 0)
  assert.equal(sent.length, 1)
})

test('an actual old machine receiver returns unknown-op and an unavailable route is incomplete', async () => {
  let reply
  const old = createMachineRpc({ sendMsg: msg => { reply = msg } })
  const result = await workingAgentLookup(store([awake('fleet:a')]), 'paper', async (_key, op, params) => {
    await old.handleRpc({ id: 'old-receiver', op, ...params })
    if (reply.error) throw new Error(reply.error)
    return reply.result
  })
  assert.match(result.incomplete[0].reason, /unknown op/)
  const sender = createDaemonRpcSender({ daemonConnections: new Map(), daemonWelcomeSeenAt: new Map(), pendingRpcs: new Map() })
  const unavailable = await workingAgentLookup(store([awake('fleet:a')]), 'paper', sender.attempt)
  assert.equal(unavailable.incomplete.length, 1)
})

test('incomplete diagnostics carry observed facts and contain app-lane delivery failure', async t => {
  const logs = []
  t.mock.method(console, 'warn', message => logs.push(message))
  let sent
  await reportWorkingAgentLookup(async (text, metadata) => { sent = { text, metadata }; throw new Error('send failed') }, 'paper', {
    agentIds: ['fleet:confirmed'], observedAt: '2026-01-01T00:00:00Z', incomplete: [{ agentId: 'fleet:missing', daemonKey: 'machine:testing', reason: 'binding-unavailable' }],
  })
  assert.match(sent.text, /incomplete at 2026-01-01T00:00:00Z/)
  assert.match(sent.text, /1 working agent\(s\) were confirmed/)
  assert.doesNotMatch(sent.text, /none awake|nobody working/)
  assert.equal(sent.metadata.type, 'working_agent_lookup_incomplete')
  assert.match(logs[0], /send failed/)
})
