// A search read of one sender's events of given types walks
// idx_events_from_type_ts(from_id, type, timestamp DESC, id DESC), one branch
// per type, and stops at the page. On idx_events_from(from_id, timestamp DESC)
// a type the sender rarely wrote is found by reading every event that sender
// ever wrote: the `skip <> X` terminal branch took 12.3-20.9 s on the iMac
// store and returned 0 rows (2026-11-15). The rows were right; the plan was
// not, so this pins the plan, and checks the rows against the walk it replaces.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { FleetStore } from './fleet-store.mjs'

const INDEX = 'idx_events_from_type_ts'
const BUSY = 'fleet:busy'
const QUIET = 'fleet:quiet'
const OTHER = 'fleet:other'
// What thread() asks for; `activity` is the participant's own terminal speech.
const THREAD_TYPES = ['chat', 'amend', 'delegate', 'task_done', 'task_update', 'report', 'activity']
const builder = fileURLToPath(new URL('../../bin/build-session-history-index.mjs', import.meta.url))

const indexExists = store => !!store.db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='index' AND name = ?",
).get(INDEX)

function populate(store) {
  const insert = store.db.prepare('INSERT INTO events (type, timestamp, from_id, text, metadata, agent_id) VALUES (?, ?, ?, ?, ?, ?)')
  const receive = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 1)')
  const at = i => new Date(Date.parse('2026-01-01T00:00:00Z') + Math.floor(i / 2) * 1000).toISOString()
  let i = 0
  const send = (type, from, to, text, metadata = null) => {
    // Two events per second, so equal timestamps exercise the id tiebreak.
    const ts = at(i++)
    const id = insert.run(type, ts, from, text, metadata, type === 'activity' ? from : null).lastInsertRowid
    receive.run(id, to, ts)
    return Number(id)
  }
  // BUSY writes a great deal of chat and almost nothing else, and has no
  // terminal speech at all -- the shape of fleet:skip, who has 225k events and
  // no activity rows. QUIET talks to BUSY a few times and speaks in its own
  // terminal. OTHER fills the store.
  for (let n = 0; n < 1500; n++) {
    send('chat', BUSY, OTHER, `busy out ${n}`)
    send('chat', OTHER, BUSY, `busy in ${n}`)
    send('activity', OTHER, OTHER, `other speech ${n}`, JSON.stringify({ tool: n % 2 ? '_text' : 'Bash' }))
    if (n % 300 === 7) send('chat', BUSY, QUIET, `busy to quiet ${n}`)
    if (n % 300 === 150) send('chat', QUIET, BUSY, `quiet to busy ${n}`)
    if (n % 500 === 3) send('report', BUSY, OTHER, `busy report ${n}`)
    if (n % 250 === 9) send('activity', QUIET, QUIET, `quiet speech ${n}`, JSON.stringify({ tool: '_text' }))
  }
  store.db.exec('ANALYZE')
}

function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), 'from-type-index-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    populate(store)
    return run(store, dbPath)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

// Every events statement the read runs, with its plan as a tree.
function capturePlans(store) {
  const prepare = store.db.prepare.bind(store.db)
  const plans = []
  store.db.prepare = sql => {
    const statement = prepare(sql)
    return new Proxy(statement, {
      get(target, key) {
        if (key === 'all' || key === 'get') {
          return (...params) => {
            if (/\bFROM events\b/.test(sql) && !/sqlite_master/.test(sql)) {
              plans.push({ sql, rows: prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) })
            }
            return target[key](...params)
          }
        }
        const value = target[key]
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  return { plans, restore: () => { store.db.prepare = prepare } }
}

// The walks on the index, each with the other steps of the subquery it drives.
// A temp B-tree among them would be a sort of every row the walk matched,
// before the LIMIT; the merge sorts outside a subquery see at most `limit`
// rows from it and are not that.
function indexWalks(plans) {
  const walks = []
  for (const { rows } of plans) {
    for (const row of rows) {
      if (!/USING INDEX idx_events_from_type_ts/.test(row.detail)) continue
      walks.push({ walk: row.detail, siblings: rows.filter(r => r.parent === row.parent && r !== row).map(r => r.detail) })
    }
  }
  return walks
}

const describe = plans => plans.map(p => `${p.sql}\n  ${p.rows.map(r => r.detail).join('\n  ')}`).join('\n\n')
const ids = rows => rows.map(row => Number(row.id))

// The same read with the index and without it. Without it is the walk
// 92a79d65 runs, which the store still takes until the attended build.
function bothWays(store, read) {
  const { plans, restore } = capturePlans(store)
  let withIndex
  try { withIndex = read() } finally { restore() }
  // A running store never loses an index, so it remembers one it has seen;
  // this test drops it, and has to say so.
  store.db.exec(`DROP INDEX ${INDEX}`)
  store._indexPresence?.delete(INDEX)
  const old = capturePlans(store)
  let without
  try { without = read() } finally { old.restore() }
  store.db.exec(FleetStore.FROM_TYPE_INDEX_SQL)
  return { withIndex, without, plans, oldPlans: old.plans }
}

test('the `busy <> quiet` terminal-speech branch seeks (from_id, activity) and stops at the page', () => withStore(store => {
  const read = () => store._queryPairEventsForSearch({ aIds: [BUSY], bIds: [QUIET], types: THREAD_TYPES, excludeTypes: ['notification_attempt'], limit: 20 })
  const { withIndex, without, plans, oldPlans } = bothWays(store, read)

  const walks = indexWalks(plans)
  const terminal = plans.find(p => /UNION/.test(p.sql))
  assert.ok(terminal, describe(plans))
  // One terminal branch per participant, each a seek on both columns.
  assert.equal((terminal.sql.match(/INDEXED BY idx_events_from_type_ts\s+WHERE events\.from_id = \? AND events\.type = 'activity'/g) || []).length, 2, terminal.sql)
  assert.ok(walks.length >= 2, describe(plans))
  for (const { walk, siblings } of walks) {
    assert.match(walk, /SEARCH events USING INDEX idx_events_from_type_ts \(from_id=\? AND type=\?\)/)
    assert.ok(!siblings.some(d => /TEMP B-TREE/.test(d)), `no sort inside the walk:\n${walk}\n  ${siblings.join('\n  ')}`)
  }
  // The walk it replaces: every event BUSY wrote, looking for activity.
  assert.ok(oldPlans.some(p => p.rows.some(r => /SEARCH events USING INDEX idx_events_from \(from_id=\?\)/.test(r.detail))), describe(oldPlans))

  assert.ok(withIndex.length > 0)
  assert.deepEqual(ids(withIndex), ids(without))
}))

test('`from: busy & type:report` reads one branch per type on the sender-and-type index', () => withStore(store => {
  const filter = { t: 'and', l: { t: 'from', x: { t: 'lit', v: 'busy', spans: [{ id: BUSY, from_ts: null, to_ts: null }] } }, r: { t: 'type', v: 'report' } }
  const read = () => store.searchAll('', { limit: 20, agent: [BUSY], type: 'report', agentOnly: true, messageFilterAst: filter })
  const { withIndex, without, plans } = bothWays(store, read)
  const walks = indexWalks(plans)
  assert.ok(walks.length >= 1, describe(plans))
  for (const { walk, siblings } of walks) {
    assert.match(walk, /\(from_id=\? AND type=\?\)/)
    assert.ok(!siblings.some(d => /TEMP B-TREE/.test(d)), `${walk}\n  ${siblings.join('\n  ')}`)
  }
  assert.equal(withIndex.length, 3)
  assert.ok(withIndex.every(row => row.from === BUSY && row.type === 'report'))
  assert.deepEqual(ids(withIndex), ids(without))
}))

// Shapes that reach the per-type branches: both read paths, every ORDER BY
// they use, a type list with and without activity, an excluded type, and the
// tool-activity predicate. Rows must be the old walk's, in the old order.
test('every sender-and-type read returns the rows and order of the walk it replaces', () => withStore(store => {
  const since = '2026-01-01T00:02:00.000Z'
  const until = '2026-01-01T00:20:00.000Z'
  const shapes = [
    ['pair, thread types', () => store._queryPairEventsForSearch({ aIds: [BUSY], bIds: [QUIET], types: THREAD_TYPES, limit: 7 })],
    ['pair, bounded', () => store._queryPairEventsForSearch({ aIds: [BUSY], bIds: [QUIET], types: THREAD_TYPES, sinceTs: since, untilTs: until, limit: 5 })],
    ['pair, no tool activity', () => store._queryPairEventsForSearch({ aIds: [QUIET], bIds: [OTHER, BUSY], types: THREAD_TYPES, excludeToolActivity: true, limit: 30 })],
    ['pair, chat only', () => store._queryPairEventsForSearch({ aIds: [BUSY], bIds: [OTHER], types: ['chat'], limit: 25 })],
    ['pair, activity excluded', () => store._queryPairEventsForSearch({ aIds: [QUIET], bIds: [BUSY], types: THREAD_TYPES, excludeTypes: ['activity'], limit: 25 })],
    ['pair, no types', () => store._queryPairEventsForSearch({ aIds: [QUIET], bIds: [BUSY], limit: 25 })],
    ['agent, newest', () => store._queryAgentEventsForSearch({ agent: BUSY, types: THREAD_TYPES, limit: 40 })],
    ['agent, bounded', () => store._queryAgentEventsForSearch({ agent: OTHER, types: ['activity', 'chat'], sinceTs: since, untilTs: until, limit: 40 })],
    ['agent, afterId', () => store._queryAgentEventsForSearch({ agent: QUIET, types: THREAD_TYPES, afterId: 100, limit: 10 })],
    ['agent, beforeId', () => store._queryAgentEventsForSearch({ agent: BUSY, types: ['report', 'chat'], beforeId: 2000, limit: 10 })],
    ['agent, sent only', () => store._queryAgentEventsForSearch({ agent: BUSY, types: ['report', 'chat'], sentOnly: true, limit: 50 })],
    ['agent, no tool activity', () => store._queryAgentEventsForSearch({ agent: OTHER, types: THREAD_TYPES, excludeToolActivity: true, excludeTypes: ['notification_attempt'], limit: 30 })],
  ]
  for (const [name, read] of shapes) {
    const { withIndex, without, plans } = bothWays(store, read)
    assert.ok(without.length > 0, `${name}: the shape returns rows`)
    assert.deepEqual(ids(withIndex), ids(without), name)
    // Non-vacuous: the two reads did take different walks wherever a type list
    // reaches a sent branch (the `no types` shape keeps idx_events_from).
    if (name !== 'pair, no types') assert.ok(indexWalks(plans).length > 0, `${name} walked ${INDEX}:\n${describe(plans)}`)
  }
}))

test('an empty store gets the index at schema time; a populated one only from the attended build', () => {
  const dir = mkdtempSync(join(tmpdir(), 'from-type-build-'))
  const dbPath = join(dir, 'fleet.db')
  const run = (...args) => spawnSync(process.execPath, [builder, dbPath, ...args], { encoding: 'utf8', timeout: 30000 })
  let store
  let reader
  try {
    store = new FleetStore(dbPath, { taskDoc: false })
    assert.ok(indexExists(store), 'an empty store creates it with its tables')
    populate(store)
    store.db.exec(`DROP INDEX ${INDEX}`)
    store.close()
    store = new FleetStore(dbPath, { taskDoc: false })
    assert.equal(indexExists(store), false, 'reopening a populated store must not read its history to build this index')

    // A search child's read-only connection, open before the build.
    reader = new FleetStore(dbPath, { readonly: true, taskDoc: false })
    assert.equal(reader._hasIndex(INDEX), false)
    const before = reader._queryPairEventsForSearch({ aIds: [BUSY], bIds: [QUIET], types: THREAD_TYPES, limit: 20 })

    const automatic = run()
    assert.equal(automatic.status, 0, automatic.stderr)
    assert.equal(indexExists(store), false, "the server's automatic builder invocation must not build it")

    const built = run('--from-type')
    assert.equal(built.status, 0, built.stderr || built.stdout)
    assert.match(built.stdout, /\[from-type-index\] building idx_events_from_type_ts on .*fleet\.db, started \d{4}-\d\d-\d\dT/)
    assert.match(built.stdout, /\[from-type-index\] built in \d+\.\d{3}s: idx_events_from_type_ts, finished \d{4}-/)
    assert.ok(indexExists(store))
    assert.match(run('--from-type').stdout, /already present; nothing to do/)

    // The child that was already running uses it without a restart.
    assert.equal(reader._hasIndex(INDEX), true, 'absence is not remembered past the build')
    const { plans, restore } = capturePlans(reader)
    let after
    try { after = reader._queryPairEventsForSearch({ aIds: [BUSY], bIds: [QUIET], types: THREAD_TYPES, limit: 20 }) } finally { restore() }
    assert.ok(indexWalks(plans).length > 0, describe(plans))
    assert.deepEqual(ids(after), ids(before))

    const usage = run('--from-type', '--amend-target')
    assert.notEqual(usage.status, 0)
    assert.match(usage.stderr, /--amend-target \| --from-type/)
  } finally {
    reader?.close()
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
