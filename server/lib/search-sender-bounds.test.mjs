import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FleetStore } from './fleet-store.mjs'

const SINCE = '2026-09-01T00:00:00.000Z'
const BEFORE = '2026-10-01T00:00:00.000Z'
const MID = '2026-09-15T00:00:00.000Z'
const lit = (id, from_ts = null, to_ts = null) => ({ t: 'lit', v: id, spans: [{ id, from_ts, to_ts }] })
const from = x => ({ t: 'from', x })

function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), 'search-sender-bounds-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    const insert = store.db.prepare('INSERT INTO events (id, type, timestamp, from_id, text) VALUES (?, ?, ?, ?, ?)')
    // Ids deliberately disagree with timestamps; another sender owns the
    // global extremes, and a later ingestion carries an older timestamp.
    insert.run(2, 'chat', MID, 'fleet:other', 'needle alpha other low')
    insert.run(8000, 'chat', MID, 'fleet:other', 'needle alpha other high')
    insert.run(10, 'chat', '2026-10-02T00:00:00.000Z', 'fleet:a', 'needle alpha future')
    insert.run(9000, 'chat', '2026-08-20T00:00:00.000Z', 'fleet:a', 'needle alpha old')
    for (let n = 0; n < 240; n++) {
      insert.run(100 + n * 17, n % 3 ? 'chat' : 'report',
        n % 2 ? MID : SINCE, n % 4 ? 'fleet:a' : 'fleet:b',
        n % 5 ? `needle alpha message ${n}` : `needle other alpha ${n}`)
    }
    return run(store)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}

function capture(store) {
  const prepare = store.db.prepare.bind(store.db)
  const plans = []
  store.db.prepare = sql => {
    const stmt = prepare(sql)
    const all = stmt.all.bind(stmt)
    stmt.all = (...params) => {
      if (/SELECT (min|max)\(id\)/.test(sql)) {
        plans.push({ sql, details: prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail) })
      }
      return all(...params)
    }
    return stmt
  }
  return { prepare, plans }
}

test('required sender bounds preserve complete ranked results and use the sender/time index', () => withStore(store => {
  // The fixture's match list is short; the bounds under test are a long one's.
  const shortMatchList = FleetStore.SEARCH_SHORT_MATCH_LIST
  FleetStore.SEARCH_SHORT_MATCH_LIST = -1
  try {
  const { prepare, plans } = capture(store)
  const cases = [
    { since: SINCE, before: BEFORE, messageFilterAst: from(lit('fleet:a')) },
    { since: SINCE, messageFilterAst: from(lit('fleet:a')) },
    { before: BEFORE, messageFilterAst: from(lit('fleet:a')) },
    { since: SINCE, before: BEFORE, messageFilterAst: from({ t: 'or', l: lit('fleet:a', MID), r: lit('fleet:b', null, MID) }) },
    { since: SINCE, before: BEFORE, fromOnly: true, agent: ['fleet:a'] },
    { since: BEFORE, before: '2026-10-01T01:00:00.000Z', messageFilterAst: from(lit('fleet:a')) },
  ]
  const run = () => cases.flatMap(options => ['needle', 'needle alpha', 'needle | other'].map(query =>
    store.searchAll(query, { limit: 17, eventOnly: true, ...options })))
  const actual = run()
  assert.ok(actual[0].length > 0)
  assert.deepEqual(actual.at(-1), [])
  assert.ok(plans.length > 0)
  for (const { sql, details } of plans) {
    assert.match(sql, /INDEXED BY idx_events_from WHERE from_id IN/)
    assert.ok(details.some(d => /USING (?:COVERING )?INDEX idx_events_from \(from_id=\? AND timestamp/.test(d)), details.join('\n'))
    assert.ok(!details.some(d => /idx_events_ts/.test(d)), details.join('\n'))
  }
  // Counterfactual: retain parameters but make the bound's sender predicate
  // always true, restoring the global timestamp walk without touching filters,
  // FTS rank, candidate limits, phrase top-ups or snippets.
  store.db.prepare = sql => prepare(sql.replace(
    /INDEXED BY idx_events_from WHERE from_id IN \(([?,]+)\) AND/g,
    (_, params) => `INDEXED BY idx_events_ts WHERE (${params.split(',').map(() => '? IS NOT NULL').join(' OR ')}) AND`,
  ))
  assert.deepEqual(run(), actual)
  } finally { FleetStore.SEARCH_SHORT_MATCH_LIST = shortMatchList }
}))

test('a sender under OR or NOT cannot narrow the date bounds', () => withStore(store => {
  // The fixture's match list is short; the bounds under test are a long one's.
  const shortMatchList = FleetStore.SEARCH_SHORT_MATCH_LIST
  FleetStore.SEARCH_SHORT_MATCH_LIST = -1
  try {
  const { plans } = capture(store)
  for (const messageFilterAst of [
    { t: 'or', l: from(lit('fleet:a')), r: { t: 'type', v: 'chat' } },
    { t: 'not', x: from(lit('fleet:a')) },
  ]) {
    const rows = store.searchAll('needle', { limit: 500, eventOnly: true, since: SINCE, before: BEFORE, messageFilterAst })
    assert.ok(rows.some(r => r.from === 'fleet:other'), 'other senders remain eligible')
  }
  assert.ok(plans.length > 0)
  assert.ok(plans.every(p => !/INDEXED BY idx_events_from/.test(p.sql)))
  } finally { FleetStore.SEARCH_SHORT_MATCH_LIST = shortMatchList }
}))
