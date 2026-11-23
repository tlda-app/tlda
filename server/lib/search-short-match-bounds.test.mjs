import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FleetStore } from './fleet-store.mjs'

const SINCE = '2026-09-01T00:00:00.000Z'
const BEFORE = '2026-10-01T00:00:00.000Z'
const IN = '2026-09-15T00:00:00.000Z'
const OUT = '2026-08-15T00:00:00.000Z'

// 5,200 `common` rows put that term past the short-list threshold; `rarity`
// appears 40 times. Ids deliberately disagree with timestamps in both
// directions, so a bound that was not a pure optimisation would show.
function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), 'search-short-match-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    const ev = store.db.prepare('INSERT INTO events (id, type, timestamp, from_id, text) VALUES (?, ?, ?, ?, ?)')
    const se = store.db.prepare('INSERT INTO session_entries (id, agent_id, session_id, role, timestamp, text) VALUES (?, ?, ?, ?, ?, ?)')
    store.db.transaction(() => {
      for (let n = 0; n < 5200; n++) {
        const ts = n % 3 ? IN : OUT
        ev.run(10 + n, n % 2 ? 'chat' : 'report', ts, 'fleet:a', `common words ${n}${n % 130 ? '' : ' rarity'}`)
        se.run(10 + n, 'fleet:a', `s1-${n}`, 'assistant', ts, `common words ${n}${n % 130 ? '' : ' rarity'}`)
      }
      ev.run(2, 'chat', IN, 'fleet:b', 'rarity at a low id inside the window')
      ev.run(90000, 'chat', OUT, 'fleet:b', 'rarity at a high id outside the window')
      se.run(2, 'fleet:b', 's2', 'user', IN, 'rarity at a low id inside the window')
      se.run(90000, 'fleet:b', 's3', 'user', OUT, 'rarity at a high id outside the window')
    })()
    // Live stores build this out of band (bin/build-session-history-index.mjs);
    // the session bounds only exist when it does.
    store.db.exec('CREATE INDEX IF NOT EXISTS idx_session_entries_ts ON session_entries(timestamp DESC)')
    return run(store)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
}

function capture(store, { forceLong = false } = {}) {
  const prepare = store.db.prepare.bind(store.db)
  const candidates = []
  store.db.prepare = sql => {
    // Counterfactual: report every match list as long, which restores the
    // bounds on the candidate query and changes nothing else.
    const effective = forceLong ? sql.replace('SELECT count(*) AS n FROM (SELECT 1 FROM', 'SELECT count(*) + 1000000 AS n FROM (SELECT 1 FROM') : sql
    if (/ORDER BY .*\.rank\s+LIMIT \?\s+\) f/s.test(sql)) candidates.push(sql)
    return prepare(effective)
  }
  return { candidates, restore: () => { store.db.prepare = prepare } }
}

const search = (store, query) => store.searchAll(query, { limit: 30, since: SINCE, before: BEFORE })
const ids = rows => rows.map(r => [r.source, r.id])

test('a short match list skips the window rowid bounds and returns the same rows', () => withStore(store => {
  const short = capture(store)
  const actual = search(store, 'rarity')
  short.restore()
  assert.ok(actual.length > 0)
  assert.ok(actual.some(r => r.source === 'fleet' && r.id === 2), 'low-id in-window row is kept')
  assert.ok(!actual.some(r => r.id === 90000), 'high-id out-of-window row is excluded')
  assert.equal(short.candidates.length, 2, short.candidates.join('\n---\n'))
  for (const sql of short.candidates) assert.doesNotMatch(sql, /SELECT (min|max)\(id\)/)

  const long = capture(store, { forceLong: true })
  const bounded = search(store, 'rarity')
  long.restore()
  for (const sql of long.candidates) assert.match(sql, /SELECT min\(id\)/)
  assert.deepEqual(ids(actual), ids(bounded))
}))

test('a long match list keeps the window rowid bounds', () => withStore(store => {
  const { candidates, restore } = capture(store)
  const rows = search(store, 'common')
  restore()
  assert.ok(rows.length > 0)
  assert.equal(candidates.length, 2)
  for (const sql of candidates) {
    assert.match(sql, /rowid >= \(SELECT min\(id\)/)
    assert.match(sql, /rowid <= \(SELECT max\(id\)/)
  }
}))

test('a sender-bounded window keeps its bounds however short the match list', () => withStore(store => {
  const { candidates, restore } = capture(store)
  const rows = store.searchAll('rarity', {
    limit: 30, since: SINCE, before: BEFORE, eventOnly: true,
    messageFilterAst: { t: 'from', x: { t: 'lit', v: 'fleet:b', spans: [{ id: 'fleet:b', from_ts: null, to_ts: null }] } },
  })
  restore()
  assert.deepEqual(ids(rows), [['fleet', 2]])
  assert.equal(candidates.length, 1, candidates.join('\n---\n'))
  assert.match(candidates[0], /rowid >= \(SELECT min\(id\) FROM events INDEXED BY idx_events_from WHERE from_id IN/)
}))
