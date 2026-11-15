import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FleetStore } from './fleet-store.mjs'

test('bounded received history seeks its timestamp index and preserves both conversation directions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'recipient-bounds-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const at = n => `2026-01-01T00:00:0${n}.000Z`
  const insert = store.db.prepare('INSERT INTO events (id,type,timestamp,from_id,text) VALUES (?,\'chat\',?,?,?)')
  const receive = store.db.prepare('INSERT INTO recipients (event_id,agent_id,timestamp,read) VALUES (?,?,?,0)')
  for (let id = 1; id <= 5; id++) {
    const from = id % 2 ? 'fleet:a' : 'fleet:b'
    const to = id % 2 ? 'fleet:b' : 'fleet:a'
    insert.run(id, at(id), from, `message ${id}`)
    receive.run(id, to, at(id))
  }
  // b also writes to a third party, so b's sent mail outweighs a's received
  // mail and the pair read walks a's received index for the b -> a direction.
  // Without it a five-row corpus is walked from the sent side both ways and
  // the received branch this test is about never runs.
  for (let id = 6; id <= 8; id++) {
    insert.run(id, at(id), 'fleet:b', `aside ${id}`)
    receive.run(id, 'fleet:c', at(id))
  }
  const prepare = store.db.prepare.bind(store.db)
  const plans = []
  store.db.prepare = sql => {
    const statement = prepare(sql)
    if (!sql.includes('CROSS JOIN events ON r.event_id = events.id')) return statement
    return { all: (...params) => {
      plans.push(prepare('EXPLAIN QUERY PLAN ' + sql).all(...params))
      return statement.all(...params)
    } }
  }
  for (const bounds of [
    { sinceTs: at(1), untilTs: at(4), expected: [2, 3, 4] },
    { sinceTs: at(3), expected: [4, 5] },
    { untilTs: at(2), expected: [1, 2] },
  ]) {
    for (const pair of [false, true]) {
      const options = { ...bounds, types: ['chat'], limit: 20 }
      const rows = pair
        ? store._queryPairEventsForSearch({ ...options, aIds: ['fleet:a'], bIds: ['fleet:b'] })
        : store._queryAgentEventsForSearch({ ...options, agent: 'fleet:a' })
      assert.deepEqual(rows.map(row => row.id), bounds.expected)
      const received = plans.at(-1).filter(row => /SEARCH r USING INDEX idx_recipients_agent_ts/.test(row.detail))
      assert.ok(received.some(row => /timestamp[<>]/.test(row.detail)), JSON.stringify(plans.at(-1)))
    }
  }
})
