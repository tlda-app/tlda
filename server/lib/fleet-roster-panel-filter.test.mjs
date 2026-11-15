import test from 'node:test'
import assert from 'node:assert/strict'
import { readFleetRoster } from './fleet-roster-page.mjs'
import { FleetStore } from './fleet-store.mjs'
import { fleetAgentProject } from '../../shared/fleet-agent-project.mjs'

const old = '2026-10-01T00:00:00.000Z'
const recent = '2026-11-15T10:00:00.000Z'
const row = (id, extra = {}) => ({
  id, friendly_name: id, labels: [], dead: false, human: false,
  last_seen: recent, last_active: old, registered_at: old,
  metadata: { model: 'opus', project: 'course' },
  runtime_status: { kind: 'ai', status: 'hibernating' }, ...extra,
})
const roster = [
  row('sleeper', { last_active: recent, metadata: { model: 'opus', project: 'chapter' } }),
  row('heartbeat-only', { last_active: null, runtime_status: { kind: 'ai', status: 'awake' } }),
  row('older'), row('other', { last_active: recent, metadata: { model: 'sol', project: 'elsewhere' } }),
  row('grandchild', { metadata: { model: 'opus', doc: 'section' } }),
]
const store = {
  getFleetTableSnapshot: async () => ({ roster, pendingShells: [], wholeFleet: { total: roster.length, dead: 0 } }),
  getAgent: async id => id === 'human' ? { id, human: true } : { id, human: false },
  getChatCounterpartIds: async () => ['sleeper', 'other'],
  getActiveAgentIdsBetween: async (since, until) => roster.filter(a => a.last_active && (!since || a.last_active >= since) && a.last_active <= until).map(a => a.id),
}
const ids = page => page.agents.map(a => a.id).sort()
const context = { knownProjects: ['course', 'chapter', 'section', 'elsewhere'], projectParents: { chapter: 'course', section: 'chapter' } }

test('actual activity range includes a hibernating agent and excludes recent heartbeats without activity', async () => {
  assert.deepEqual(ids(await readFleetRoster(store, { activeSince: recent, activeUntil: recent })), ['other', 'sleeper'])
  assert.deepEqual(ids(await readFleetRoster(store, { activeUntil: old })), ['grandchild', 'older'])
  await assert.rejects(readFleetRoster(store, { activeSince: 'nonsense' }), { status: 400 })
  await assert.rejects(readFleetRoster(store, { activeSince: recent, activeUntil: old }), { status: 400 })
})

test('project filter includes transitive picker descendants and composes with existing name/model grammar', async () => {
  assert.deepEqual(ids(await readFleetRoster(store, { project: 'course' }, context)), ['grandchild', 'heartbeat-only', 'older', 'sleeper'])
  assert.deepEqual(ids(await readFleetRoster(store, { project: 'course', filter: 'model:opus & sleeper', activeSince: recent }, context)), ['sleeper'])
  assert.deepEqual(ids(await readFleetRoster(store, { project: 'chapter' }, context)), ['grandchild', 'sleeper'])
  assert.deepEqual(ids(await readFleetRoster(store, { project: 'cour' }, context)), [])
})

test('talked-with composes before pagination and requires a human identity', async () => {
  const first = await readFleetRoster(store, { talkedWith: 'human', limit: 1 })
  assert.equal(first.matched, 2)
  assert.ok(first.nextCursor)
  assert.match(first.pagination.nextCall || JSON.stringify(first.pagination), /talkedWith/)
  const second = await readFleetRoster(store, { talkedWith: 'human', limit: 1, cursor: first.nextCursor })
  assert.deepEqual([...ids(first), ...ids(second)].sort(), ['other', 'sleeper'])
  await assert.rejects(readFleetRoster(store, { talkedWith: 'sleeper' }), { status: 400 })
})

test('autocomplete reads beyond the visible page and does not change unfiltered rows', async () => {
  const page = await readFleetRoster(store, { options: '1', limit: 1 }, context)
  assert.equal(page.agents.length, 1)
  assert.equal(page.matched, roster.length)
  assert.deepEqual(page.filterOptions.names, roster.map(a => a.friendly_name).sort())
  assert.deepEqual(page.filterOptions.models, ['opus', 'sol'])
  assert.deepEqual(page.filterOptions.projects, ['chapter', 'course', 'elsewhere', 'section'])
  assert.equal((await readFleetRoster(store)).filterOptions, undefined)
})

test('full-roster options and matching are not restricted to 500 visible rows; dead scope remains explicit', async () => {
  const many = Array.from({ length: 550 }, (_, i) => row(`agent-${i}`, { metadata: { model: `model-${i}`, project: `project-${i}` } }))
  const dead = row('retired', { dead: true, metadata: { model: 'retired-model', project: 'retired-project' } })
  const large = {
    ...store,
    getFleetTableSnapshot: async () => ({ roster: many, pendingShells: [], wholeFleet: { total: 551, dead: 1 } }),
    getDeadAgents: async () => [dead],
  }
  const options = await readFleetRoster(large, { options: '1', limit: 500 })
  assert.equal(options.agents.length, 500)
  assert.equal(options.filterOptions.names.length, 550)
  assert.ok(options.filterOptions.models.includes('model-549'))
  assert.ok(options.filterOptions.projects.includes('project-549'))
  assert.ok(!options.filterOptions.names.includes('retired'))
  assert.deepEqual(ids(await readFleetRoster(large, { filter: 'agent-549' })), ['agent-549'])
  const withDead = await readFleetRoster(large, { filter: 'dead | !dead', options: '1' })
  assert.equal(withDead.matched, 551)
  assert.ok(withDead.filterOptions.names.includes('retired'))
  assert.deepEqual(ids(await readFleetRoster(large, { filter: 'dead' })), ['retired'])
})

test('project identity matches metadata, labels and known cwd without inventing a project', () => {
  assert.equal(fleetAgentProject({ metadata: { project: 'primary', doc: 'other' } }), 'primary')
  assert.equal(fleetAgentProject({ labels: ['project:chapter'] }), 'chapter')
  assert.equal(fleetAgentProject({ labels: ['course'] }, ['course']), 'course')
  assert.equal(fleetAgentProject({ cwd: '/work/course' }, ['course']), 'course')
  assert.equal(fleetAgentProject({ cwd: '/work/not-a-project' }, ['course']), '')
})

test('panel ID traversal survives heartbeat changes and removal of its previous tail', async () => {
  let current = ['a', 'b', 'c', 'd'].map(id => row(id))
  const changing = { ...store, getFleetTableSnapshot: async () => ({ roster: current, pendingShells: [], wholeFleet: { total: current.length, dead: 0 } }) }
  const first = await readFleetRoster(changing, { order: 'id', limit: 2 })
  assert.deepEqual(ids(first), ['a', 'b'])
  current[1] = { ...current[1], last_seen: '2026-11-16T00:00:00.000Z', runtime_status: { kind: 'ai', status: 'awake' } }
  const changed = await readFleetRoster(changing, { order: 'id', limit: 2, cursor: first.nextCursor })
  assert.deepEqual(ids(changed), ['c', 'd'])
  current = current.filter(agent => agent.id !== 'b')
  const removed = await readFleetRoster(changing, { order: 'id', limit: 2, cursor: first.nextCursor })
  assert.deepEqual(ids(removed), ['c', 'd'])
  assert.equal(removed.nextCursor, null)
})

test('talked-with reads distinct reciprocal chat counterparts, excluding system/activity/self and unrelated chats', async () => {
  const db = new FleetStore(':memory:', { taskDoc: false })
  try {
    const event = db.db.prepare('INSERT INTO events (type, timestamp, from_id, text) VALUES (?, ?, ?, ?)')
    const recipient = db.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 1)')
    const add = (type, from, to) => {
      const id = event.run(type, old, from, '').lastInsertRowid
      for (const target of to) recipient.run(id, target, old)
    }
    add('chat', 'human', ['outgoing', 'group'])
    add('chat', 'incoming', ['human'])
    add('chat', 'incoming', ['human'])
    add('chat', 'human', ['human'])
    add('chat', 'unrelated', ['outgoing'])
    add('activity', 'activity-only', ['human'])
    add('system', 'system-only', ['human'])
    assert.deepEqual(db.getChatCounterpartIds('human').sort(), ['group', 'incoming', 'outgoing'])
    event.run('activity', recent, 'incoming', '')
    assert.ok(db.getActiveAgentIdsBetween(old, old).includes('incoming'), 'later activity must not erase a match within the interval')
    assert.ok(!db.getActiveAgentIdsBetween(old, old).includes('outgoing'), 'receiving is not acting')
  } finally { db.close() }
})
