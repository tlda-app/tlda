import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { FleetStore } from './fleet-store.mjs'

const builder = fileURLToPath(new URL('../../bin/build-session-history-index.mjs', import.meta.url))
const indexExists = store => !!store.db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_events_amend_target'",
).get()

function addEvent(store, id, type, amends, text = String(id)) {
  store.db.prepare('INSERT INTO events(id, type, timestamp, text, metadata) VALUES (?, ?, ?, ?, ?)')
    .run(id, type, '2026-01-01T00:00:00Z', text, JSON.stringify({ amends }))
}

test('latest amendment seeks its original id without changing filtering or hydration', () => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  const prepare = store.db.prepare.bind(store.db)
  let lookup
  store.db.prepare = sql => {
    const stmt = prepare(sql)
    if (sql.includes("json_extract(metadata, '$.amends') = ?")) lookup = stmt
    return stmt
  }
  try {
    addEvent(store, 99, 'amend', 100, 'earlier than original')
    addEvent(store, 100, 'chat', null, 'original')
    addEvent(store, 101, 'amend', 100, 'first edit')
    addEvent(store, 102, 'amend', 100, 'latest edit')
    addEvent(store, 103, 'chat', null, 'never amended')
    addEvent(store, 104, 'chat', 100, 'wrong event type')
    addEvent(store, 105, 'amend', '100', 'string target is distinct')
    for (let id = 106; id < 206; id++) addEvent(store, id, 'amend', 103 + id, 'unrelated')

    const result = store.getLatestAmendForEvent(100)
    assert.equal(result.id, 102)
    assert.equal(result.text, 'latest edit')
    assert.deepEqual(result.metadata, { amends: 100 })
    assert.equal(store.getLatestAmendForEvent(103), null)
    const plan = () => prepare(`EXPLAIN QUERY PLAN ${lookup.source}`).all(100, 100).map(row => row.detail).join('\n')
    assert.match(plan(), /SEARCH events USING INDEX idx_events_amend_target \(<expr>=\? AND id>\?\)/)
    assert.doesNotMatch(plan(), /USE TEMP B-TREE/)

    const history = store.getAmendsForEvent(100)
    assert.deepEqual(history.map(event => event.id), [101, 102])
    assert.deepEqual(history[1].metadata, { amends: 100 })
    assert.deepEqual(store.getAmendsForEvent(103), [])
    assert.match(plan(), /SEARCH events USING INDEX idx_events_amend_target/)
    assert.doesNotMatch(plan(), /USE TEMP B-TREE/)

    // Positive control: the plan assertion distinguishes the old scanning path.
    store.db.exec('DROP INDEX idx_events_amend_target')
    assert.doesNotMatch(plan(), /idx_events_amend_target/)
    assert.equal(store.getLatestAmendForEvent(100).id, result.id)
  } finally {
    store.db.prepare = prepare
    store.close()
  }
})

test('populated stores defer the index to the explicit builder, not automatic startup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-amend-index-'))
  const dbPath = join(dir, 'fleet.db')
  let store
  const run = (...args) => {
    const result = spawnSync(process.execPath, [builder, dbPath, ...args], { encoding: 'utf8', timeout: 15000 })
    assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error))
    return result.stdout
  }
  try {
    store = new FleetStore(dbPath, { taskDoc: false })
    assert.ok(indexExists(store))
    addEvent(store, 100, 'chat', null, 'original')
    addEvent(store, 101, 'amend', 100, 'retained edit')
    store.db.exec('DROP INDEX idx_events_amend_target')
    store.close()
    store = new FleetStore(dbPath, { taskDoc: false })
    assert.equal(indexExists(store), false, 'reopening a populated store must not scan its history to build this index')
    run()
    assert.equal(indexExists(store), false, 'the existing automatic builder invocation must not build the amendment index')
    run('--amend-target')
    assert.ok(indexExists(store))
    assert.equal(store.getLatestAmendForEvent(100).text, 'retained edit')
    assert.match(run('--amend-target'), /already present; nothing to do/)
    addEvent(store, 102, 'amend', 100, 'later edit')
    assert.equal(store.getLatestAmendForEvent(100).text, 'later edit')
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
