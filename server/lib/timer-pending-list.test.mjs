// listPendingTimerEvents returns exactly the live timers: pending:true rows
// of type timer, soonest fire_at first. Fired and cancelled timers keep
// their rows with pending:false, so the query prefilters on the literal and
// keeps json_extract off the bulk of timer history.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FleetStore } from './fleet-store.mjs'

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-timer-pending-'))
  try { await fn(join(dir, 'fleet.db')) } finally { await rm(dir, { recursive: true, force: true }) }
}

test('only pending timers are listed, soonest first, without extracting fired rows', async () => {
  await withStore(async dbPath => {
    const store = new FleetStore(dbPath, { taskDoc: false })
    try {
      const insert = store.db.prepare(`INSERT INTO events (type, timestamp, from_id, text, metadata) VALUES (?, ?, 'fleet:tlda', ?, ?)`)
      const t = '2026-11-24T16:00:00Z'
      insert.run('timer', t, 'later', JSON.stringify({ pending: true, fire_at: '2026-11-25T00:00:00Z' }))
      insert.run('timer', t, 'fired', JSON.stringify({ pending: false, state: 'fired', fire_at: '2026-11-24T15:00:00Z' }))
      insert.run('timer', t, 'sooner', JSON.stringify({ pending: true, fire_at: '2026-11-24T17:00:00Z' }))
      insert.run('timer', t, 'cancelled', JSON.stringify({ pending: false, state: 'cancelled' }))
      insert.run('timer', t, 'noflag', JSON.stringify({ state: 'migrated' }))
      insert.run('chat', t, 'chat', JSON.stringify({ pending: true }))
      const sqls = []
      const prepare = store.db.prepare.bind(store.db)
      store.db.prepare = sql => { sqls.push(sql); return prepare(sql) }
      const pending = store.listPendingTimerEvents()
      store.db.prepare = prepare
      assert.deepEqual(pending.map(e => e.text), ['sooner', 'later'])
      assert.match(sqls.at(-1), /LIKE '%"pending":true%'/, 'fired rows are prefiltered out of extraction')
    } finally { store.close() }
  })
})
