import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseFilter } from '../../shared/fleet-labels.mjs'
import { APP_LANE_ADDRESS, buildCardRecipients, createUnattributedNotice, workingAgentLookup } from './build-card-recipients.mjs'
import { createProjectWorkingAgents } from '../../daemon/project-working-agents.mjs'
import { FleetStore } from './fleet-store.mjs'

const agents = [
  { id: 'fleet:writer', route_daemon_key: 'machine:testing', runtime_status: { kind: 'ai', status: 'awake' } },
  { id: 'fleet:asleep', route_daemon_key: 'machine:testing', runtime_status: { kind: 'ai', status: 'hibernating' } },
  { id: 'fleet:elsewhere', route_daemon_key: 'machine:testing', runtime_status: { kind: 'ai', status: 'awake' } },
  { id: 'fleet:person', human: true, runtime_status: { kind: 'human', status: 'here' } },
]
const owner = createProjectWorkingAgents({ daemonKey: 'machine:testing', permissionLedger: {
  getProcessBindingSummary: (id, daemonKey) => ({ id, daemonKey, tmuxSession: 'test', cwd: id === 'fleet:writer' ? '/work/_projects/paper' : '/work/other' }),
} })
const readWorking = async () => (await workingAgentLookup({ getAliveAgents: async () => agents }, 'paper', async (_key, _op, params) => owner(params))).agentIds

test('a diagnostic build card goes to agent subscribers and the saver, never a human monitor', () => {
  assert.deepEqual(buildCardRecipients({ subscribers: [{ id: 'fleet:watcher' }, { id: 'fleet:reader', human: true }], diagnostic: true, editedBy: 'fleet:writer', projectAgentIds: ['fleet:other'] }).sort(),
    ['fleet:watcher', 'fleet:writer'])
})

test('a successful build still reaches an explicit human monitor', () => {
  assert.deepEqual(buildCardRecipients({ subscribers: [{ id: 'fleet:reader', human: true }], editedBy: 'fleet:writer' }).sort(),
    ['fleet:reader', 'fleet:writer'])
})

test('with no saver, the card goes to the awake agents working on the project, never a human or a sleeping agent', async () => {
  const ids = await readWorking()
  assert.deepEqual(ids, ['fleet:writer'])
  assert.deepEqual(buildCardRecipients({ subscribers: [], editedBy: null, projectAgentIds: ids }), ['fleet:writer'])
})

test('a card nobody can be credited with never addresses a human', async () => {
  const recipients = buildCardRecipients({ subscribers: [], editedBy: null, projectAgentIds: await readWorking() })
  assert.ok(!recipients.includes('fleet:person'))
  assert.deepEqual(buildCardRecipients({ subscribers: [], editedBy: null, projectAgentIds: [] }), [])
})

test('the app lane hears about unattributed saves once per project per window', () => {
  let t = 0
  const notice = createUnattributedNotice({ windowMs: 1000, now: () => t })
  assert.equal(notice('deck'), true)
  assert.equal(notice('deck'), false)
  assert.equal(notice('other'), true)
  t = 1500
  assert.equal(notice('deck'), true)
})

test('the working agents are read from a store that answers with a Promise', async () => {
  assert.deepEqual(await readWorking(), ['fleet:writer'])
})

// 2026-11-11: once the browser editor names its editor, a person's own save
// must still not reach them. It goes to the agents working on the project.
test('a person who saved does not get the card; the project agents do', async () => {
  const ids = await readWorking()
  const recipients = buildCardRecipients({ subscribers: [], editedBy: 'fleet:person', editorIsHuman: true, projectAgentIds: ids })
  assert.deepEqual(recipients, ['fleet:writer'])
})

test('the app lane address resolves live on-call holders through the chat filter, excluding humans, bots, and dead agents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-app-lane-'))
  try {
    const store = new FleetStore(join(dir, 'fleet.db'))
    const now = '2026-11-12T00:00:00.000Z'
    const resolve = expr => store.resolveChatRecipients(parseFilter(expr), { filter: expr })
    assert.equal(APP_LANE_ADDRESS, 'on-call & !human & !bot')

    store.upsertAgent({ id: 'fleet:gone', friendly_name: 'gone', labels: ['on-call'], registered_at: now, last_seen: now })
    store.markDead('fleet:gone')
    assert.deepEqual(resolve(APP_LANE_ADDRESS), [], 'a dead on-call holder is excluded')

    store.upsertAgent({ id: 'fleet:skip', friendly_name: 'skip', labels: ['on-call'], human: true, registered_at: now, last_seen: now })
    assert.deepEqual(resolve('on-call'), ['fleet:skip'])
    assert.deepEqual(resolve(APP_LANE_ADDRESS), [], 'a human holding on-call is excluded')
    store.upsertAgent({ id: 'fleet:skip', friendly_name: 'skip', labels: [], human: true, registered_at: now, last_seen: now })

    store.upsertAgent({ id: 'fleet:todd', friendly_name: 'todd', labels: ['on-call', 'bot'], registered_at: now, last_seen: now })
    assert.deepEqual(resolve('on-call'), ['fleet:todd'])
    assert.deepEqual(resolve(APP_LANE_ADDRESS), [], 'a bot holding on-call is excluded')
    store.upsertAgent({ id: 'fleet:todd', friendly_name: 'todd', labels: ['bot'], registered_at: now, last_seen: now })

    store.upsertAgent({ id: 'fleet:ops', friendly_name: 'app-ops', labels: ['on-call'], registered_at: now, last_seen: now })
    store.upsertAgent({ id: 'fleet:pm', friendly_name: 'app-pm', labels: [], registered_at: now, last_seen: now })
    assert.deepEqual(resolve(APP_LANE_ADDRESS), ['fleet:ops'])

    store.markDead('fleet:ops')
    assert.deepEqual(resolve(APP_LANE_ADDRESS), [], 'no live AI holder: nobody, so the caller logs')
    store.close?.()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cloud seats on a daemonless route are not asked about and do not make the lookup incomplete', async () => {
  const asked = []
  const lookup = await workingAgentLookup({ getAliveAgents: async () => [
    { id: 'fleet:local', route_daemon_key: 'mini:testing', runtime_status: { kind: 'ai', status: 'awake' } },
    { id: 'fleet:cloud', route_daemon_key: 'claude-cloud-david:cloud', runtime_status: { kind: 'ai', status: 'awake' } },
  ] }, 'paper', async (key, _op, params) => {
    asked.push(key)
    return { outcomes: params.agent_ids.map(agentId => ({ agentId, outcome: 'match' })) }
  }, { daemonless: key => key === 'claude-cloud-david:cloud' })
  assert.deepEqual(asked, ['mini:testing'])
  assert.deepEqual(lookup.agentIds, ['fleet:local'])
  assert.deepEqual(lookup.incomplete, [])
})
