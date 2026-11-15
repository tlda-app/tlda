import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgentPanelFilterReader, agentFilterChatCounterparts } from './agent-panel-filter-reader.ts'
import { EMPTY_AGENT_PANEL_FILTER, agentPanelFilterQuery } from './agent-panel-filter.ts'
import { agentPanelColumnOrder } from './fleet-agent-panel-order.ts'

const settle = () => new Promise(resolve => setImmediate(resolve))
function clock(start = Date.parse('2026-11-15T12:00:00Z')) {
  let time = start
  let next = 0
  const timers = new Map()
  return {
    now: () => time,
    later(fn, delay) { const id = ++next; timers.set(id, { fn, at: time + delay }); return id },
    cancel(id) { timers.delete(id) },
    async advance(ms) {
      time += ms
      for (const [id, timer] of [...timers]) if (timer.at <= time) { timers.delete(id); timer.fn() }
      await settle()
    },
  }
}

test('9300 matches read 19 pages once; 100 heartbeats and hydration read zero additional pages', async () => {
  const c = clock()
  const all = Array.from({ length: 9300 }, (_, i) => ({ id: `fleet:${String(i).padStart(5, '0')}`, name: `agent-${i}`, friendly_name: `agent-${i}`,
    status: 'hibernating', metadata: { model: 'gpt-6' }, last_active: new Date(c.now()).toISOString() }))
  const calls = []
  let shown = []
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, model: 'gpt-6' }, userId: '', showDead: false, options: false,
    initialAgents: all.slice(0, 50), ...c,
    fetchPage: async query => {
      calls.push(new URLSearchParams(query))
      const ids = query.get('filter').match(/fleet:\d+/g)
      const result = ids ? all.filter(row => ids.includes(row.id) && row.metadata.model === 'gpt-6') : all
      const offset = Number(query.get('cursor') || 0)
      return { agents: result.slice(offset, offset + 500), nextCursor: offset + 500 < result.length ? String(offset + 500) : null }
    }, publish: rows => { shown = rows }, status() {}, hold() {},
  })
  reader.start(); await settle()
  assert.equal(calls.length, 19)
  assert.equal(shown.length, 9300)
  reader.changed({ agents: all }) // holding the off-page matches
  for (let i = 0; i < 100; i++) reader.changed({ changed: [{ ...all[i * 90], last_seen: new Date(c.now() + i).toISOString() }], removed: [] })
  await c.advance(1000)
  assert.equal(calls.length, 19)
  all[9000] = { ...all[9000], metadata: { model: 'other' } }
  reader.changed({ changed: [all[9000]], removed: [] })
  await c.advance(200)
  assert.equal(calls.length, 20)
  assert.ok(calls.at(-1).get('filter').includes('fleet:09000'))
  assert.equal(shown.length, 9299)
  reader.changed({ reset: true, agents: all }); await c.advance(200)
  assert.equal(calls.length, 39, 'reconnect/reset does one full 19-page traversal')
  reader.dispose()
})

test('unheld hibernating activity enters through one scoped request; relative cutoff moves and expires without network', async () => {
  const c = clock()
  const filter = { ...EMPTY_AGENT_PANEL_FILTER, activeWithinMs: 3600000 }
  let shown = []
  const calls = []
  const row = { id: 'fleet:unheld', status: 'hibernating', last_active: new Date(c.now()).toISOString() }
  const reader = createAgentPanelFilterReader({ filter, userId: '', showDead: false, options: false, ...c,
    fetchPage: async query => { calls.push(new URLSearchParams(query)); return { agents: query.get('filter') ? [row] : [] } },
    publish: rows => { shown = rows }, status() {}, hold() {},
  })
  reader.start(); await settle()
  await c.advance(60000)
  row.last_active = new Date(c.now()).toISOString()
  reader.changed({ changed: [row], removed: [] }); await c.advance(200)
  assert.equal(calls.length, 2)
  assert.equal(shown[0].id, row.id)
  assert.equal(Date.parse(calls[1].get('activeSince')) - Date.parse(calls[0].get('activeSince')), 60200)
  await c.advance(3600001)
  assert.equal(shown.length, 0)
  assert.equal(calls.length, 2, 'expiry is local, with no roster reread')
  reader.dispose()
})

test('counterparts use actual chat sender and recipient IDs in both directions, excluding non-chat and co-recipients', () => {
  assert.deepEqual(agentFilterChatCounterparts([
    { type: 'chat', from: 'human', recipients: ['new-agent', 'human'] },
    { type: 'chat', from: 'incoming', recipients: ['human', 'bystander'] },
    { type: 'activity', from: 'ignored', recipients: ['human'] },
    { type: 'chat', from: 'human', recipients: ['new-agent'] },
  ], 'human'), ['new-agent', 'incoming'])
})

test('disposed filter never publishes a late response or schedules another request', async () => {
  let finish
  let published = 0
  let held = 0
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, name: 'one' }, userId: '', showDead: false, options: false,
    fetchPage: () => new Promise(resolve => { finish = resolve }), publish: () => published++, status() {}, hold: () => held++,
  })
  reader.start(); reader.dispose(); finish({ agents: [{ id: 'late' }], nextCursor: 'more' }); await settle()
  assert.equal(published, 0); assert.equal(held, 0)
})

test('relative selection resolves against query time, explicit dates remain absolute', () => {
  const relative = { ...EMPTY_AGENT_PANEL_FILTER, activeWithinMs: 3600000 }
  assert.equal(agentPanelFilterQuery(relative, '', false, 7200000).get('activeSince'), '1970-01-01T01:00:00.000Z')
  assert.equal(agentPanelFilterQuery(relative, '', false, 10800000).get('activeSince'), '1970-01-01T02:00:00.000Z')
  const explicit = { ...EMPTY_AGENT_PANEL_FILTER, activeSince: '2026-11-01T00:00:00Z' }
  assert.equal(agentPanelFilterQuery(explicit, '', false, 0).get('activeSince'), agentPanelFilterQuery(explicit, '', false, 999999).get('activeSince'))
})

test('250 changed counterpart IDs use bounded demand-driven batches, not full traversals', async () => {
  const c = clock()
  const calls = []
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, talkedToMe: true }, userId: 'human', showDead: false, options: false, ...c,
    fetchPage: async query => { calls.push(new URLSearchParams(query)); return { agents: [] } }, publish() {}, status() {}, hold() {},
  })
  reader.start(); await settle()
  reader.counterparts(Array.from({ length: 250 }, (_, i) => `fleet:${i}`))
  await c.advance(200); await c.advance(200)
  assert.equal(calls.length, 2)
  reader.loadMore(); await c.advance(200)
  reader.loadMore(); await c.advance(200)
  assert.equal(calls.length, 4)
  assert.deepEqual(calls.slice(1).map(query => query.get('filter').match(/fleet:\d+/g).length), [100, 100, 50])
  reader.dispose()
})

test('failed scoped work stays visible and retries its IDs on explicit retry; in-flight changes are not lost', async () => {
  const c = clock()
  let fail = true
  let shown = []
  const errors = []
  const calls = []
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, model: 'gpt-6' }, userId: '', showDead: false, options: false, ...c,
    fetchPage: async query => {
      calls.push(new URLSearchParams(query))
      if (calls.length === 1) return { agents: [] }
      if (fail) throw new Error('temporary failure')
      return { agents: [{ id: 'fleet:retry' }] }
    }, publish: rows => { shown = rows }, status: (_loading, error) => { if (error) errors.push(error) }, hold() {},
  })
  reader.start(); await settle()
  reader.changed({ changed: [{ id: 'fleet:retry', metadata: { model: 'gpt-6' } }], removed: [] })
  await c.advance(200); await c.advance(10000)
  assert.equal(calls.length, 2, 'failure does not spin or silently broaden')
  assert.deepEqual(errors, ['temporary failure'])
  for (let i = 0; i < 100; i++) {
    reader.changed({ changed: [{ id: 'fleet:retry', metadata: { model: 'gpt-6' }, last_seen: new Date(c.now() + i).toISOString() }], removed: [] })
    await c.advance(200)
  }
  assert.equal(calls.length, 2, 'unchanged heartbeats must not retry retained failed work')
  fail = false; reader.retry(); await c.advance(200)
  assert.equal(calls.length, 3)
  assert.ok(calls.at(-1).get('filter').includes('fleet:retry'))
  assert.equal(shown[0].id, 'fleet:retry')
  reader.dispose()
})

test('a meaningful membership update retries retained failed work', async () => {
  const c = clock()
  let fail = true
  let calls = 0
  let shown = []
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, model: 'gpt-6' }, userId: '', showDead: false, options: false, ...c,
    fetchPage: async () => {
      calls++
      if (calls === 1) return { agents: [] }
      if (fail) throw new Error('temporary failure')
      return { agents: [] }
    }, publish: rows => { shown = rows }, status() {}, hold() {},
  })
  reader.start(); await settle()
  reader.changed({ changed: [{ id: 'fleet:retry', metadata: { model: 'gpt-6' } }], removed: [] }); await c.advance(200)
  assert.equal(calls, 2)
  fail = false
  reader.changed({ changed: [{ id: 'fleet:retry', metadata: { model: 'other' } }], removed: [] }); await c.advance(200)
  assert.equal(calls, 3)
  assert.deepEqual(shown, [])
  reader.dispose()
})

test('a mutation received during initial pagination is rechecked afterward', async () => {
  const c = clock()
  let finishInitial
  const calls = []
  let shown = []
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, model: 'gpt-6' }, userId: '', showDead: false, options: false, ...c,
    fetchPage: query => {
      calls.push(new URLSearchParams(query))
      if (calls.length === 1) return new Promise(resolve => { finishInitial = resolve })
      return Promise.resolve({ agents: [] })
    }, publish: rows => { shown = rows }, status() {}, hold() {},
  })
  reader.start()
  reader.changed({ changed: [{ id: 'fleet:moved', metadata: { model: 'other' } }], removed: [] })
  finishInitial({ agents: [{ id: 'fleet:moved', model: 'gpt-6' }] }); await settle()
  await c.advance(200)
  assert.equal(calls.length, 2)
  assert.equal(shown.length, 0)
  reader.dispose()
})

test('sparse history search stops after five candidate pages and finds a hibernating agent on later demand', async () => {
  const c = clock()
  const calls = []
  let shown = []
  let hasMore = false
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, talkedToMe: true }, userId: 'human', showDead: false, options: false, ...c,
    fetchPage: async query => {
      const page = Number(query.get('cursor') || 0)
      calls.push(page)
      assert.equal(query.get('limit'), '10')
      return { agents: page === 7 ? [{ id: 'fleet:sleeper', name: 'sleeper', status: 'hibernating' }] : [], matched: null, nextCursor: page < 9 ? String(page + 1) : null }
    }, publish: (rows, _options, page) => { shown = rows; hasMore = page.hasMore }, status() {}, hold() {},
  })
  reader.start(); await settle()
  assert.deepEqual(calls, [0, 1, 2, 3, 4])
  assert.equal(shown.length, 0)
  assert.equal(hasMore, true, 'empty pages are not an exhausted no-match result')
  await c.advance(10000)
  assert.equal(calls.length, 5, 'search does not continue without demand')
  reader.loadMore(); await c.advance(200)
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(shown[0].id, 'fleet:sleeper')
  assert.equal(shown[0].status, 'hibernating')
  assert.equal(hasMore, false)
  reader.dispose()
})

test('dense history pages publish at most fifty matches per demand and headers sort loaded matches', async () => {
  const c = clock()
  let calls = 0
  let shown = []
  let hasMore = false
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, activeSince: '2026-01-01T00:00:00Z' }, userId: '', showDead: false, options: false, ...c,
    fetchPage: async query => {
      calls++
      const page = Number(query.get('cursor') || 0)
      return { agents: Array.from({ length: 10 }, (_, i) => ({ id: `fleet:${page * 10 + i}`, name: String(999 - page * 10 - i) })), nextCursor: page < 19 ? String(page + 1) : null, matched: null }
    }, publish: (rows, _options, page) => { shown = rows; hasMore = page.hasMore }, status() {}, hold() {},
  })
  reader.start(); await settle()
  assert.equal(calls, 5); assert.equal(shown.length, 50); assert.equal(hasMore, true)
  const keys = { name: row => row.name, model: () => '', project: () => '', ctx: () => null, task: () => null }
  const sorted = [...shown].sort((a, b) => agentPanelColumnOrder(a, b, { sort: 'name', asc: true }, keys))
  assert.equal(sorted[0].name, '950'); assert.equal(sorted.at(-1).name, '999')
  reader.loadMore(); await c.advance(200)
  assert.equal(calls, 10); assert.equal(shown.length, 100)
  reader.dispose()
})

test('reset aborts in-flight candidate search and ignores its late response', async () => {
  const c = clock()
  let finishOld
  let oldSignal
  let calls = 0
  let shown = []
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, talkedToMe: true }, userId: 'human', showDead: false, options: false, ...c,
    fetchPage: (_query, signal) => {
      calls++
      if (calls === 1) { oldSignal = signal; return new Promise(resolve => { finishOld = resolve }) }
      return Promise.resolve({ agents: [{ id: 'fleet:current' }], nextCursor: null, matched: null })
    }, publish: rows => { shown = rows }, status() {}, hold() {},
  })
  reader.start(); reader.refresh()
  assert.equal(oldSignal.aborted, true)
  await c.advance(200)
  assert.equal(shown[0].id, 'fleet:current')
  finishOld({ agents: [{ id: 'fleet:obsolete' }], nextCursor: 'old-cursor' }); await settle()
  assert.deepEqual(shown.map(row => row.id), ['fleet:current'])
  assert.equal(calls, 2)
  reader.dispose()
})

test('rolling expiry uses exact matched event time without replacing displayed current activity', async () => {
  const c = clock()
  const matchedAt = new Date(c.now()).toISOString()
  let shown = []
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, activeWithinMs: 3600000 }, userId: '', showDead: false, options: false, ...c,
    fetchPage: async () => ({ agents: [
      { id: 'fleet:legacy-null', last_active: null, activityMatchedAt: matchedAt },
      { id: 'fleet:legacy-stale', last_active: '2020-01-01T00:00:00Z', activityMatchedAt: matchedAt },
    ], nextCursor: null, matched: null }),
    publish: rows => { shown = rows }, status() {}, hold() {},
  })
  reader.start(); await settle()
  assert.equal(shown.length, 2)
  assert.equal(shown[0].last_active, null)
  assert.equal(shown[1].last_active, '2020-01-01T00:00:00Z')
  await c.advance(3600001)
  assert.equal(shown.length, 0)
  reader.dispose()
})

test('scoped synthetic history pauses after five pages without deleting an unassessed match', async () => {
  const c = clock()
  const calls = []
  let shown = []
  let hasMore = false
  const row = { id: 'fleet:dense', name: 'dense', last_active: '2026-11-15T11:00:00Z' }
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, activeSince: '2026-01-01T00:00:00Z' }, userId: '', showDead: false, options: false, ...c,
    fetchPage: async query => {
      const scoped = !!query.get('filter')
      const page = Number(query.get('cursor') || 0)
      calls.push({ scoped, page })
      if (!scoped) return { agents: [row], nextCursor: null }
      return { agents: [], nextCursor: page < 7 ? String(page + 1) : null, matched: null }
    }, publish: (rows, _options, page) => { shown = rows; hasMore = page.hasMore }, status() {}, hold() {},
  })
  reader.start(); await settle()
  reader.changed({ changed: [{ ...row, last_active: '2026-11-15T12:00:00Z' }], removed: [] })
  await c.advance(200)
  assert.equal(calls.length, 6)
  assert.equal(shown[0].id, row.id, 'absence from incomplete history pages is not a negative match')
  assert.equal(hasMore, true)
  await c.advance(10000)
  assert.equal(calls.length, 6, 'scoped history does not automatically exhaust the cursor')
  reader.loadMore(); await c.advance(200)
  assert.deepEqual(calls.filter(call => call.scoped).map(call => call.page), [0, 1, 2, 3, 4, 5, 6, 7])
  assert.equal(shown.length, 0, 'only exhausted scope can remove unmatched old row')
  assert.equal(hasMore, false)
  reader.dispose()
})

test('Search more demand survives a pending scoped-delta debounce', async () => {
  const c = clock()
  const calls = []
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, talkedToMe: true }, userId: 'human', showDead: false, options: false, ...c,
    fetchPage: async query => {
      const scoped = !!query.get('filter')
      const page = Number(query.get('cursor') || 0)
      calls.push({ scoped, page })
      return { agents: [], nextCursor: scoped || page >= 9 ? null : String(page + 1), matched: null }
    }, publish() {}, status() {}, hold() {},
  })
  reader.start(); await settle()
  assert.equal(calls.length, 5)
  reader.counterparts(['fleet:contact'])
  reader.loadMore()
  await c.advance(200)
  assert.equal(calls.length, 6, 'queued scoped membership runs first')
  await c.advance(200)
  assert.deepEqual(calls.filter(call => !call.scoped).map(call => call.page), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  reader.dispose()
})

for (const mutation of ['changed', 'removed']) test(`paused scoped search preserves a newer ${mutation} delta and rejects stale matches`, async () => {
  const c = clock()
  const row = { id: 'fleet:mutating', last_active: '2026-11-15T11:00:00Z' }
  let shown = []
  let hasMore = false
  let scopedStarts = 0
  let calls = 0
  let finishResume
  const reader = createAgentPanelFilterReader({ filter: { ...EMPTY_AGENT_PANEL_FILTER, activeSince: '2026-01-01T00:00:00Z' }, userId: '', showDead: false, options: false, ...c,
    fetchPage: query => {
      calls++
      if (!query.get('filter')) return Promise.resolve({ agents: [row] })
      const page = Number(query.get('cursor') || 0)
      if (!page) scopedStarts++
      if (scopedStarts > 1) return Promise.resolve({ agents: [] })
      if (page === 5) return new Promise(resolve => { finishResume = resolve })
      return Promise.resolve({ agents: page === 0 ? [row] : [], nextCursor: String(page + 1) })
    }, publish: (rows, _options, page) => { shown = rows; hasMore = page.hasMore }, status() {}, hold() {},
  })
  reader.start(); await settle()
  reader.changed({ changed: [{ ...row, last_active: '2026-11-15T12:00:00Z' }] })
  await c.advance(200)
  assert.equal(calls, 6)
  const delta = mutation === 'removed' ? { removed: [row.id] } : { changed: [{ ...row, last_active: '2026-11-15T13:00:00Z' }] }
  reader.changed(delta)
  reader.loadMore(); await c.advance(200)
  // Even an in-flight page from the obsolete evaluation cannot resurrect it.
  finishResume({ agents: [row], nextCursor: null }); await settle()
  assert.equal(shown.length, mutation === 'removed' ? 0 : 1)
  assert.equal(hasMore, true, 'newer delta still needs its own evaluation')
  await c.advance(10000)
  assert.equal(calls, 7, 'paused newer work does not run automatically')
  reader.loadMore(); await c.advance(200)
  assert.equal(scopedStarts, 2)
  assert.equal(shown.length, 0)
  assert.equal(hasMore, false)
  reader.dispose()
})
