import test from 'node:test'
import assert from 'node:assert/strict'
import { readFleetRoster } from './fleet-roster-page.mjs'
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
  getAgentsByIds: async ids => roster.filter(a => ids.includes(a.id)),
  getAgent: async id => id === 'human' ? { id, human: true } : { id, human: false },
  getChatCounterpartIdsForCandidates: async (human, candidates) => candidates.filter(id => ['sleeper', 'other'].includes(id)),
  getAgentActivityPage: async (id, { since, until }) => {
    const active = roster.find(a => a.id === id)?.last_active
    return { matched: Boolean(active && (!since || active >= since) && (!until || active <= until)), matchedAt: active, nextCursor: null, rawRows: 1 }
  },
}
const ids = page => page.agents.map(a => a.id).sort()
const context = { knownProjects: ['course', 'chapter', 'section', 'elsewhere'], projectParents: { chapter: 'course', section: 'chapter' } }

const allIds = async query => {
  let cursor, found = []
  do {
    const page = await readFleetRoster(store, { ...query, ...(cursor ? { cursor } : {}) })
    found.push(...ids(page)); cursor = page.nextCursor
  } while (cursor)
  return found.sort()
}

test('actual activity range includes a hibernating agent and excludes recent heartbeats without activity', async () => {
  assert.deepEqual(await allIds({ activeSince: recent, activeUntil: recent }), ['other', 'sleeper'])
  assert.deepEqual(await allIds({ activeUntil: old }), ['grandchild', 'older'])
  await assert.rejects(readFleetRoster(store, { activeSince: 'nonsense' }), { status: 400 })
  await assert.rejects(readFleetRoster(store, { activeSince: recent, activeUntil: old }), { status: 400 })
})

test('project filter includes transitive picker descendants and composes with existing name/model grammar', async () => {
  assert.deepEqual(ids(await readFleetRoster(store, { project: 'course' }, context)), ['grandchild', 'heartbeat-only', 'older', 'sleeper'])
  assert.deepEqual(ids(await readFleetRoster(store, { project: 'course', filter: 'model:opus & sleeper', activeSince: recent }, context)), ['sleeper'])
  assert.deepEqual(ids(await readFleetRoster(store, { project: 'chapter' }, context)), ['grandchild', 'sleeper'])
  assert.deepEqual(ids(await readFleetRoster(store, { project: 'cour' }, context)), [])
})

test('talked-with pages candidates newest-active first, preserves empty continuation, and requires a human', async () => {
  let cursor, pages = [], found = []
  do {
    const page = await readFleetRoster(store, { talkedWith: 'human', limit: 1, ...(cursor ? { cursor } : {}) })
    assert.equal(page.matched, null)
    assert.equal(page.evaluatedCandidates, 1)
    pages.push(page)
    found.push(...ids(page))
    cursor = page.nextCursor
  } while (cursor)
  // Recent active agents (`other`, `sleeper`) arrive on the earliest pages;
  // older non-matching candidates still yield empty pages with continuation.
  assert.deepEqual(ids(pages[0]), ['other'])
  assert.deepEqual(ids(pages[1]), ['sleeper'])
  assert.equal(pages[2].agents.length, 0)
  assert.ok(pages[2].nextCursor)
  assert.match(pages[2].pagination, /More candidates remain/)
  assert.deepEqual(found.sort(), ['other', 'sleeper'])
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

test('grammar, parent project, and approved scope narrow candidates before history reads', async () => {
  const called = []
  const scoped = { ...store, getChatCounterpartIdsForCandidates: async (human, candidates) => { called.push(...candidates); return candidates } }
  const page = await readFleetRoster(scoped, { talkedWith: 'human', project: 'course', filter: 'model:opus' }, { ...context, allowIds: new Set(['sleeper', 'other']), })
  assert.deepEqual(called, ['sleeper'])
  assert.deepEqual(ids(page), ['sleeper'])
})

test('history request caps candidate probes, resumes past a removed tail, and ignores heartbeat order', async () => {
  let current = Array.from({ length: 23 }, (_, i) => row(`agent-${String(i).padStart(2, '0')}`))
  const called = []
  const large = { ...store,
    getFleetTableSnapshot: async () => ({ roster: current }),
    getChatCounterpartIdsForCandidates: async (human, candidates) => { called.push(...candidates); return candidates.filter(id => id === 'agent-22') },
  }
  const first = await readFleetRoster(large, { talkedWith: 'human', limit: 500 })
  assert.equal(called.length, 10)
  assert.equal(first.agents.length, 0)
  current = current.filter(a => a.id !== 'agent-09').map(a => ({ ...a, last_seen: old }))
  const second = await readFleetRoster(large, { talkedWith: 'human', cursor: first.nextCursor })
  const third = await readFleetRoster(large, { talkedWith: 'human', cursor: second.nextCursor })
  assert.deepEqual(ids(third), ['agent-22'])
  assert.equal(third.nextCursor, null)
  assert.equal(new Set(called).size, called.length)
})

test('activity budget resumes inside a synthetic-only history and preserves exact matching time', async () => {
  let calls = 0
  const scoped = { ...store,
    getFleetTableSnapshot: async () => ({ roster: [row('sleeper', { last_active: null })] }),
    getAgentActivityPage: async (id, { cursor }) => {
      calls++
      const offset = cursor?.id || 0
      return offset === 4 ? { matched: true, matchedAt: recent, nextCursor: null, rawRows: 1 }
        : { matched: false, nextCursor: { id: offset + 1, timestamp: recent }, rawRows: 250 }
    },
  }
  const first = await readFleetRoster(scoped, { activeSince: old })
  assert.equal(calls, 4)
  assert.equal(first.activityRawRows, 1000)
  assert.deepEqual(ids(first), [])
  assert.ok(first.nextCursor)
  const second = await readFleetRoster(scoped, { activeSince: old, cursor: first.nextCursor })
  assert.deepEqual(ids(second), ['sleeper'])
  assert.equal(second.agents[0].last_active, null)
  assert.equal(second.agents[0].activityMatchedAt, recent)
  assert.equal(second.nextCursor, null)
})

test('cancellation prevents subsequent candidate or activity reads', async () => {
  const controller = new AbortController()
  let calls = 0
  const scoped = { ...store, getChatCounterpartIdsForCandidates: async () => { calls++; controller.abort(); return [] } }
  await assert.rejects(readFleetRoster(scoped, { talkedWith: 'human' }, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(calls, 1)
  const activityController = new AbortController()
  calls = 0
  const active = { ...store, getAgentActivityPage: async () => { calls++; activityController.abort(); return { matched: false, nextCursor: { id: 1, timestamp: recent }, rawRows: 250 } } }
  await assert.rejects(readFleetRoster(active, { activeSince: old }, { signal: activityController.signal }), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('rolling cutoff exhausts an older pending activity cursor without a stale-cursor query', async () => {
  let calls = 0
  const scoped = { ...store,
    getFleetTableSnapshot: async () => ({ roster: [row('sleeper')] }),
    getAgentActivityPage: async () => { calls++; return { matched: false, nextCursor: { timestamp: old, id: calls }, rawRows: 250 } },
  }
  const first = await readFleetRoster(scoped, { activeSince: old })
  assert.equal(calls, 4)
  const second = await readFleetRoster(scoped, { activeSince: recent, cursor: first.nextCursor })
  assert.equal(calls, 4)
  assert.equal(second.nextCursor, null)
  assert.deepEqual(ids(second), [])
})

test('exact activity removes noncandidates before talked-to probes', async () => {
  const calls = []
  const scoped = { ...store, getChatCounterpartIdsForCandidates: async (human, candidates) => { calls.push(...candidates); return candidates } }
  const page = await readFleetRoster(scoped, { talkedWith: 'human', activeSince: recent, filter: 'older | sleeper' })
  assert.deepEqual(calls, ['sleeper'])
  assert.deepEqual(ids(page), ['sleeper'])
})

test('history filters surface recently active high-UUID agents on page 1 instead of scanning ancient low UUIDs', async () => {
  const ancient = Array.from({ length: 120 }, (_, i) => row(`fleet:${String(i).padStart(8, '0')}`, { last_active: old }))
  const target = row('fleet:cc9157fa', { friendly_name: 'cornfield-options-carbon', last_active: recent, metadata: { model: 'carbon', project: 'validity-dec03' } })
  const huge = {
    ...store,
    getFleetTableSnapshot: async () => ({ roster: [...ancient, target], pendingShells: [], wholeFleet: { total: 121, dead: 0 } }),
    getChatCounterpartIdsForCandidates: async (_human, candidates) => candidates.filter(id => id === target.id),
    getAgentActivityPage: async (id, { since }) => ({
      matched: id === target.id && (!since || recent >= since),
      matchedAt: id === target.id ? recent : null,
      nextCursor: null,
      rawRows: 1,
    }),
  }
  const byTime = await readFleetRoster(huge, { activeSince: recent, limit: 10 })
  assert.deepEqual(ids(byTime), [target.id], 'recent agent with high hex ID must appear on page 1 of activeSince')
  const byTalk = await readFleetRoster(huge, { talkedWith: 'human', limit: 10 })
  assert.deepEqual(ids(byTalk), [target.id], 'recent agent with high hex ID must appear on page 1 of talkedWith')
})

test('a book item\'s project filter finds the agents who worked on it, not every agent of its book', async () => {
  // Skip, 2026-11-30: viewing a deck that is one item of a book, the Agents
  // panel's default project scope showed no agents. The agent editing the deck
  // is attached to the book, and a project's scope reaches only its descendants.
  const bookRoster = [
    row('lead', { metadata: { model: 'opus', project: 'book' } }),
    row('bystander', { metadata: { model: 'opus', project: 'book' } }),
    row('named-writer', { metadata: { model: 'opus', project: 'elsewhere' } }),
  ]
  const bookStore = { ...store, getFleetTableSnapshot: async () => ({ roster: bookRoster, pendingShells: [], wholeFleet: { total: 3, dead: 0 } }) }
  const bookContext = { knownProjects: ['book', 'item', 'elsewhere'], projectParents: { item: 'book' } }
  assert.deepEqual(ids(await readFleetRoster(bookStore, { project: 'item' }, bookContext)), [], 'attribution alone finds nobody')
  const asked = []
  // Revision trailers name an agent by fleet id or by name.
  const projectWorkers = async projects => { asked.push(...projects); return projects.includes('item') ? ['lead', 'named-writer'] : [] }
  assert.deepEqual(ids(await readFleetRoster(bookStore, { project: 'item' }, { ...bookContext, projectWorkers })), ['lead', 'named-writer'])
  assert.deepEqual(asked, ['item'])
  // The book's scope keeps its attributed agents and adds its items' workers.
  asked.length = 0
  assert.deepEqual(ids(await readFleetRoster(bookStore, { project: 'book' }, { ...bookContext, projectWorkers })), ['bystander', 'lead', 'named-writer'])
  assert.deepEqual(asked.sort(), ['book', 'item'])
  // Workers compose with the name grammar like any other candidate.
  assert.deepEqual(ids(await readFleetRoster(bookStore, { project: 'item', filter: 'named-writer' }, { ...bookContext, projectWorkers })), ['named-writer'])
  // No project filter, no history read.
  asked.length = 0
  await readFleetRoster(bookStore, {}, { ...bookContext, projectWorkers })
  assert.deepEqual(asked, [])
})
