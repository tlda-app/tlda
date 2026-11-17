import test from 'node:test'
import assert from 'node:assert/strict'
import { createSyncWarningNotices } from './sync-warning-notices.mjs'

// prec-scribe's checkout on 2026-11-10: no path segment equals the project, so
// "working on the project" never named it.
const agents = [
  { id: 'fleet:aaaa1111', friendly_name: 'prec-scribe', cwd: '/home/u/work/qtm285-next-week-nsw-precision-nov05', runtime_status: 'awake', labels: [] },
  { id: 'fleet:bbbb2222', friendly_name: 'second-scribe', cwd: '/home/u/elsewhere', runtime_status: 'awake', labels: [] },
  { id: 'fleet:cccc3333', friendly_name: 'on-call', cwd: '/home/u/tlda', runtime_status: 'awake', labels: ['on-call'] },
  { id: 'fleet:skip', friendly_name: 'skip', human: true, cwd: '/home/u', runtime_status: 'awake', labels: [] },
]

function harness() {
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
    tellAppLane: async (text, metadata) => {
      const event = await fleetStore.share({ type: 'chat', from: 'fleet:tlda', to: 'fleet:cccc3333', text, metadata })
      return { event_ids: [event.id] }
    },
    now: () => clock,
  })
  const refuse = actor => notices.publish({ project: 'nsw-precision', baseText: '⚠️ daemon sync error on **nsw-precision**: refused; git -C /x merge abc', metadataType: 'daemon_warning', severity: 'critical', actor })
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
  for (const actor of [null, undefined, 'fleet:skip']) {
    const { chats, refuse } = harness()
    await refuse(actor)
    assert.deepEqual(chats.map(chat => chat.to), ['fleet:cccc3333'], `actor ${actor}`)
  }
})

test('a changed condition reaches chat immediately instead of incrementing the old condition', async () => {
  const { chats, updates, notices } = harness()
  for (const baseText of ['checkout is on main', 'checkout is on draft', 'checkout is on main']) {
    await notices.publish({ project: 'paper', baseText, metadataType: 'daemon_warning', severity: 'critical' })
  }
  assert.deepEqual(chats.map(chat => chat.text), ['checkout is on main', 'checkout is on draft', 'checkout is on main'])
  assert.deepEqual(updates, [])
})
