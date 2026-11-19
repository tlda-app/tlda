// Filter-only search reads walk one agent's traffic on the index that orders
// it, and stop at the page. What this pins is the PLAN, because the failure it
// guards against returned the right rows: `type:chat & involving: skip`,
// `from: skip & type:chat` and `skip <> X` all answered correctly and took past
// the 30 s search bound on the live store, by scanning every chat or activity
// event in it (idx_events_type / idx_events_type_id) or by walking a mailbox
// the filter could never match.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { FleetStore } from './fleet-store.mjs'

const BUSY = 'fleet:busy'
const QUIET = 'fleet:quiet'
const OTHER = 'fleet:other'

function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), 'driving-index-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    const insert = store.db.prepare('INSERT INTO events (type, timestamp, from_id, text, agent_id) VALUES (?, ?, ?, ?, ?)')
    const receive = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 1)')
    const at = i => new Date(Date.parse('2026-01-01T00:00:00Z') + i * 1000).toISOString()
    let i = 0
    const send = (type, from, to, text) => {
      const ts = at(i++)
      const id = insert.run(type, ts, from, text, type === 'activity' ? from : null).lastInsertRowid
      receive.run(id, to, ts)
      return Number(id)
    }
    // The busy agent writes and receives a lot; the quiet one talked to it
    // twice. Activity and chat both dominate the table, as they do live.
    const pair = []
    for (let n = 0; n < 300; n++) {
      send('chat', BUSY, OTHER, `busy out ${n}`)
      send('chat', OTHER, BUSY, `busy in ${n}`)
      send('activity', OTHER, OTHER, `other speech ${n}`)
      if (n === 40) pair.push(send('chat', BUSY, QUIET, 'busy to quiet'))
      if (n === 200) pair.push(send('chat', QUIET, BUSY, 'quiet to busy'))
    }
    store.db.exec('ANALYZE')
    return run(store, pair)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// Every statement the read prepares, with its plan, captured as it runs.
function capturePlans(store) {
  const prepare = store.db.prepare.bind(store.db)
  const plans = []
  store.db.prepare = sql => {
    const statement = prepare(sql)
    return new Proxy(statement, {
      get(target, key) {
        if (key === 'all' || key === 'get') {
          return (...params) => {
            if (/\bevents\b/.test(sql)) plans.push({ sql, plan: prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail) })
            return target[key](...params)
          }
        }
        const value = target[key]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  return plans
}

const lit = (v, id) => ({ t: 'lit', v, spans: [{ id, from_ts: null, to_ts: null }] })
const details = plans => plans.flatMap(p => p.plan)

test('`type:chat & involving:` walks the agent\'s own indexes, not every chat event', () => withStore(store => {
  const plans = capturePlans(store)
  const rows = store.searchAll('', {
    limit: 20, agent: [BUSY], type: 'chat', agentOnly: true,
    messageFilterAst: { t: 'and', l: { t: 'type', v: 'chat' }, r: { t: 'or', l: { t: 'from', x: lit('busy', BUSY) }, r: { t: 'to', x: lit('busy', BUSY) } } },
  })
  assert.equal(rows.length, 20)
  const plan = details(plans)
  assert.ok(plan.some(d => /SEARCH r USING INDEX idx_recipients_agent_ts \(agent_id=\?\)/.test(d)), plan.join('\n'))
  // Sent mail of one type: the sender-and-type index a fresh store has.
  assert.ok(plan.some(d => /SEARCH events USING INDEX idx_events_from_type_ts \(from_id=\? AND type=\?\)/.test(d)), plan.join('\n'))
  assert.ok(!plan.some(d => /idx_events_type/.test(d)), `a type index drives no branch:\n${plan.join('\n')}`)
  // On a corpus this size the planner happens to choose these indexes by
  // itself; on the live store it chose idx_events_type_id. The read has to
  // name its driving index rather than depend on the statistics.
  const read = plans.find(p => /UNION/.test(p.sql))
  assert.match(read.sql, /FROM recipients r INDEXED BY idx_recipients_agent_ts\s+CROSS JOIN events/)
  assert.match(read.sql, /FROM events INDEXED BY idx_events_from_type_ts/)
}))

test('`from: X & type:chat` reads X\'s sent mail only', () => withStore(store => {
  const plans = capturePlans(store)
  const rows = store.searchAll('', {
    limit: 20, agent: [BUSY], type: 'chat', agentOnly: true,
    messageFilterAst: { t: 'and', l: { t: 'from', x: lit('busy', BUSY) }, r: { t: 'type', v: 'chat' } },
  })
  assert.equal(rows.length, 20)
  assert.ok(rows.every(row => row.from === BUSY))
  const plan = details(plans)
  assert.ok(plan.some(d => /SEARCH events USING INDEX idx_events_from_type_ts \(from_id=\? AND type=\?\)/.test(d)), plan.join('\n'))
  const reads = plans.filter(p => /FROM events INDEXED BY idx_events_from_type_ts/.test(p.sql))
  assert.ok(reads.length, plans.map(p => p.sql).join('\n'))
  assert.ok(!plans.some(p => /JOIN recipients r|recipients r INDEXED BY/.test(p.sql)), `no received-mail walk:\n${plans.map(p => p.sql).join('\n')}`)
}))

test('`busy <> quiet` is walked from the quiet end in both directions and finds the whole conversation', () => withStore((store, pair) => {
  const plans = capturePlans(store)
  const rows = store._queryPairEventsForSearch({ aIds: [BUSY], bIds: [QUIET], excludeTypes: ['notification_attempt'], limit: 20 })
  assert.deepEqual(rows.map(row => Number(row.id)).sort((a, b) => a - b), pair)
  const read = plans.find(p => /UNION/.test(p.sql))
  assert.ok(read, 'the pair read ran')
  assert.ok(!read.plan.some(d => /idx_events_type/.test(d)), `no type-index scan:\n${read.plan.join('\n')}`)
  // The quiet party is the one whose ids drive each direction.
  const branchParams = read.sql.match(/from_id = \?|r\.agent_id = \?/g) || []
  assert.ok(branchParams.length >= 2, read.sql)
  assert.ok(/INDEXED BY idx_recipients_agent_ts/.test(read.sql), 'busy -> quiet is read from quiet\'s received mail')
}))

test('filtered text candidates start at FTS and preserve the complete ranked page', () => withStore(store => {
  const prepare = store.db.prepare.bind(store.db)
  const queries = [
    ['busy out', { type: 'chat', since: '2026-01-01T00:01:00.000Z' }],
    ['busy out', { type: 'chat', since: '2026-01-01T00:01:00.000Z', before: '2026-01-01T00:08:00.000Z' }],
    ['busy | quiet', { type: 'chat', agent: [QUIET] }],
    ['other speech', { type: 'activity' }],
    ['nonexistentterm', { type: 'chat' }],
  ]
  const options = extra => ({ limit: 17, eventOnly: true, ...extra })
  // The old planner is the counterfactual for results, including phrase
  // top-up, snippets, recipient membership, and the final JS ranking.
  store.db.prepare = sql => prepare(sql.replace(/CROSS JOIN events e ON e.id = (events_fts|activity_events_fts)\.rowid/g, 'JOIN events e ON e.id = $1.rowid'))
  const before = queries.map(([query, extra]) => store.searchAll(query, options(extra)))
  store.db.prepare = prepare
  const plans = capturePlans(store)
  const after = queries.map(([query, extra]) => store.searchAll(query, options(extra)))
  assert.deepEqual(after, before)
  assert.equal(after[0].length, 17)
  assert.equal(after[1].length, 17)
  assert.equal(after[2].length, 2)
  assert.equal(after[3].length, 17)
  assert.deepEqual(after[4], [])
  const candidates = plans.filter(p => /FROM (?:events_fts|activity_events_fts)\s+(?:CROSS )?JOIN events e/.test(p.sql) && /ORDER BY/.test(p.sql))
  assert.ok(candidates.length >= queries.length)
  for (const read of candidates) {
    assert.match(read.sql, /FROM (?:events_fts|activity_events_fts)\s+CROSS JOIN events e/)
    const driving = read.plan.find(line => !/^CO-ROUTINE\b/.test(line))
    assert.match(driving || '', /SCAN (?:events_fts|activity_events_fts) VIRTUAL TABLE/)
    assert.ok(read.plan.some(line => /SEARCH e USING .*(?:rowid|id)=\?/.test(line)), read.plan.join('\n'))
  }
}))
