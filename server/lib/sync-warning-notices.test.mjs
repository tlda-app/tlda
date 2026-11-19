import test from 'node:test'
import assert from 'node:assert/strict'
import { createSyncWarningNotices } from './sync-warning-notices.mjs'

const agents = [
  { id: 'fleet:aaaa1111', friendly_name: 'scribe', route_daemon_key: 'machine:testing', runtime_status: { kind: 'ai', status: 'awake' } },
  { id: 'fleet:bbbb2222', friendly_name: 'second-scribe', route_daemon_key: 'machine:testing', runtime_status: { kind: 'ai', status: 'awake' } },
  { id: 'fleet:cccc3333', friendly_name: 'on-call', route_daemon_key: 'machine:testing', runtime_status: { kind: 'ai', status: 'awake' }, labels: ['on-call'] },
  { id: 'fleet:person', human: true, runtime_status: { kind: 'human', status: 'here' } },
]

function harness({ send, tellFails = false } = {}) {
  const chats = []
  const updates = []
  let clock = 1_000_000
  const fleetStore = {
    getAliveAgents: async () => agents,
    findAgent: async query => agents.find(agent => agent.id === query || agent.friendly_name === query) || null,
    share: async event => { chats.push(event); return { id: chats.length } },
    updateEventText: async (id, text) => { updates.push({ id, text }) },
  }
  const notices = createSyncWarningNotices({
    fleetStore,
    sendDaemonEphemeral: send || (async (_key, _op, { agent_ids }) => ({ outcomes: agent_ids.map(agentId => ({ agentId, outcome: 'nonmatch' })) })),
    tellAppLane: async (text, metadata) => {
      if (tellFails) throw new Error('app lane unavailable')
      const event = await fleetStore.share({ type: 'chat', from: 'fleet:tlda', to: 'fleet:cccc3333', text, metadata })
      return { event_ids: [event.id] }
    },
    now: () => clock,
  })
  const refuse = actor => notices.publish({ project: 'paper', baseText: '⚠️ daemon sync error on **paper**: refused; git -C /x merge abc', metadataType: 'daemon_warning', severity: 'critical', actor })
  return { chats, updates, refuse, notices, later: ms => { clock += ms } }
}

test('a refused save reaches the agent that saved it, whatever its checkout is called', async () => {
  const { chats, refuse } = harness()
  await refuse('fleet:aaaa1111')
  assert.deepEqual(chats.map(chat => chat.to).sort(), ['fleet:aaaa1111', 'fleet:cccc3333'], 'the saver, in addition to today\'s recipient')
  assert.match(chats[0].text, /git -C \/x merge abc/, 'with the message unchanged')
})

test('a second saver refused for the same reason within the window hears its own', async () => {
  const { chats, updates, refuse, later } = harness()
  await refuse('fleet:aaaa1111')
  later(60_000)
  await refuse('fleet:bbbb2222')
  assert.deepEqual(chats.map(chat => chat.to).filter(to => to !== 'fleet:cccc3333'), ['fleet:aaaa1111', 'fleet:bbbb2222'])
  later(60_000)
  await refuse('fleet:aaaa1111')
  assert.equal(chats.filter(chat => chat.to === 'fleet:aaaa1111').length, 1, 'a repeat for the same saver is counted, not sent again')
  assert.ok(updates.some(update => /×2/.test(update.text)))
})

test('with no actor, or a human actor, the notice goes where it went before', async () => {
  for (const actor of [null, undefined, 'fleet:person']) {
    const { chats, refuse } = harness()
    await refuse(actor)
    assert.deepEqual(chats.map(chat => chat.to), ['fleet:cccc3333'], `actor ${actor}`)
  }
})

test('working agents still hear a refused known saver, excluding duplicate saver delivery and retaining five-minute slots', async () => {
  const { chats, updates, refuse, later } = harness({ send: async (_key, _op, { agent_ids }) => ({
    outcomes: agent_ids.map(agentId => ({ agentId, outcome: agentId === 'fleet:cccc3333' ? 'nonmatch' : 'match' })),
  }) })
  await refuse('fleet:aaaa1111')
  assert.deepEqual(chats.map(chat => chat.to), ['fleet:aaaa1111', 'fleet:bbbb2222'])
  later(60_000)
  await refuse('fleet:aaaa1111')
  assert.equal(chats.length, 2)
  assert.equal(updates.length, 2)
  later(5 * 60_000)
  await refuse('fleet:aaaa1111')
  assert.equal(chats.length, 4)
})

test('saver is sent before unresolved lookup and remains delivered when app-lane reporting fails', async t => {
  t.mock.method(console, 'warn', () => {})
  let reject
  const { chats, refuse } = harness({ tellFails: true, send: () => new Promise((_resolve, fail) => { reject = fail }) })
  const run = refuse('fleet:aaaa1111')
  for (let tick = 0; tick < 30 && !reject; tick++) await Promise.resolve()
  assert.equal(typeof reject, 'function', 'lookup reached the transport')
  assert.deepEqual(chats.map(chat => chat.to), ['fleet:aaaa1111'])
  reject(new Error('unknown op'))
  await run
  assert.deepEqual(chats.map(chat => chat.to), ['fleet:aaaa1111'])
})

test('partial sync lookup retains matches and reports incomplete separately from the warning', async () => {
  const { chats, refuse } = harness({ send: async () => ({ outcomes: [
    { agentId: 'fleet:aaaa1111', outcome: 'match' },
    { agentId: 'fleet:bbbb2222', outcome: 'unresolved', reason: 'binding-unavailable' },
    { agentId: 'fleet:cccc3333', outcome: 'nonmatch' },
  ] }) })
  await refuse(null)
  assert.deepEqual(chats.map(chat => chat.to), ['fleet:aaaa1111', 'fleet:cccc3333'])
  assert.equal(chats[1].metadata.type, 'working_agent_lookup_incomplete')
  assert.match(chats[1].text, /incomplete/)
})

test('a changed condition reaches chat immediately instead of incrementing the old condition', async () => {
  const { chats, updates, notices } = harness()
  for (const baseText of ['checkout is on main', 'checkout is on draft', 'checkout is on main']) {
    await notices.publish({ project: 'paper', baseText, metadataType: 'daemon_warning', severity: 'critical' })
  }
  assert.deepEqual(chats.map(chat => chat.text), ['checkout is on main', 'checkout is on draft', 'checkout is on main'])
  assert.deepEqual(updates, [])
})
