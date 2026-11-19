import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { parseMessageFilter } from '../../shared/fleet-labels.mjs'
import { FleetStore } from './fleet-store.mjs'
import { agentNodesInMessageFilter } from './message-filter-sql.mjs'

function resolveFilter(store, expr) {
  const ast = parseMessageFilter(expr)
  for (const node of agentNodesInMessageFilter(ast)) {
    node.spans = store.resolveAgentSpans({ fragment: node.v })
  }
  return ast
}

test('prefiltered FTS search defers recipients subquery and large text/metadata hydration until after LIMIT', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prefilter-search-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(() => {
    store.close?.()
    rmSync(dir, { recursive: true, force: true })
  })

  const largePadding = 'filler_context_block '.repeat(600) // ~12.6 KB per row -> forces SQLite overflow pages
  const metaJson = JSON.stringify({ channel: 'deck-review', notes: 'x'.repeat(2048) })

  const populate = store.db.transaction(() => {
    store.db.prepare(
      "INSERT INTO agents (id, friendly_name, registered_at, last_seen) VALUES ('fleet:skip', 'skip', '2026-01-01T00:00:00Z', '2026-11-19T00:00:00Z')"
    ).run()
    store.db.prepare(
      "INSERT INTO agents (id, friendly_name, registered_at, last_seen) VALUES ('fleet:other', 'other', '2026-01-01T00:00:00Z', '2026-11-19T00:00:00Z')"
    ).run()
    const insEvent = store.db.prepare(
      'INSERT INTO events (id, type, timestamp, from_id, text, metadata, task_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    const insRecip = store.db.prepare(
      'INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 1)'
    )
    const insSession = store.db.prepare(
      'INSERT INTO session_entries (agent_id, session_id, role, timestamp, text) VALUES (?, ?, ?, ?, ?)'
    )

    for (let i = 0; i < 2500; i++) {
      const id = 10000 + i
      const ts = new Date(Date.parse('2026-11-01T00:00:00Z') + i * 1000).toISOString()
      const type = i % 25 === 0 ? 'delegate' : (i % 5 === 0 ? 'task_done' : 'chat')
      const from = i % 7 === 0 ? 'fleet:other' : 'fleet:skip'
      const keyword = i === 2491
        ? 'ordinary-sampling rare disjunct needle'
        : (i % 2 === 0 ? 'homework-08 draft update' : 'hw8 problem check')
      insEvent.run(id, type, ts, from, `${keyword} row-${i} ${largePadding}`, metaJson, null)
      insRecip.run(id, 'fleet:builder-a', ts)
      insRecip.run(id, 'fleet:builder-b', ts)
      insRecip.run(id, 'fleet:pm-carbon', ts)
    }

    for (let i = 0; i < 400; i++) {
      const ts = new Date(Date.parse('2026-11-01T00:00:00Z') + i * 1000).toISOString()
      insSession.run('fleet:builder-a', 'sess-1', 'assistant', ts, `homework-08 session note ${i} ${largePadding}`)
    }
  })
  populate()

  const capturedPlans = []
  const origPrepare = store.db.prepare.bind(store.db)
  store.db.prepare = sql => {
    const stmt = origPrepare(sql)
    return new Proxy(stmt, {
      get(target, prop) {
        if (prop === 'all') {
          return (...params) => {
            if (sql.includes('events_fts') || sql.includes('session_entries_fts')) {
              const planRows = origPrepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
              capturedPlans.push({ sql, params, planRows })
            }
            return target.all(...params)
          }
        }
        const val = target[prop]
        return typeof val === 'function' ? val.bind(target) : val
      },
    })
  }

  // 1. Disjunctive prefiltered query (`from:fleet:skip` + OR expression)
  const exprFilter = resolveFilter(store, 'from:fleet:skip')
  const orResults = await store.searchAll('hw8 | homework-08 | ordinary-sampling', {
    limit: 20,
    messageFilterAst: exprFilter,
  })
  assert.equal(orResults.length, 20)
  assert.ok(orResults.every(r => r.from === 'fleet:skip'), 'prefilter must restrict to fleet:skip')
  assert.ok(orResults.every(r => Array.isArray(r.recipients) && r.recipients.length === 3), 'recipients array hydrated cleanly')
  assert.ok(orResults.some(r => r.text.includes('ordinary-sampling rare disjunct needle')), 'rare OR disjunct floats via FTS rank')

  const eventPlan = capturedPlans.find(p => p.sql.includes('FROM (') && p.sql.includes('events_fts'))
  assert.ok(eventPlan, `expected two-stage subquery SQL for hasEventPreFilter, got:\n${capturedPlans.map(p => p.sql).join('\n---\n')}`)

  // Counterfactual plan verification: CORRELATED SCALAR SUBQUERY (recipients) must be parented at root (parent === 0), NOT inside the inner f subquery!
  const innerSubqueryNode = eventPlan.planRows.find(r => /\bf\b/.test(r.detail))
  assert.ok(innerSubqueryNode, `expected inner subquery f in EXPLAIN QUERY PLAN: ${JSON.stringify(eventPlan.planRows)}`)
  const recipientsScalarNode = eventPlan.planRows.find(r => /SCALAR SUBQUERY/.test(r.detail))
  assert.ok(recipientsScalarNode, `expected scalar subquery for recipients: ${JSON.stringify(eventPlan.planRows)}`)
  assert.equal(
    recipientsScalarNode.parent,
    0,
    `recipients subquery must execute on outer post-LIMIT rows (parent=0), not inside pre-limit sort (got parent=${recipientsScalarNode.parent}): ${JSON.stringify(eventPlan.planRows)}`,
  )

  // 2. Single-term prefiltered query (`eventBonusOrder` puts chat +90 above task_done +55) + session prefilter (`since` + `!from:fleet:other`)
  capturedPlans.length = 0
  const singleResults = await store.searchAll('homework-08', {
    limit: 20,
    since: '2026-11-01T00:00:10.000Z',
    messageFilterAst: resolveFilter(store, '!from:fleet:other'),
  })
  assert.equal(singleResults.length, 20)
  assert.ok(singleResults.every(r => r.from !== 'fleet:other'))
  const sessionPlan = capturedPlans.find(p => p.sql.includes('FROM (') && p.sql.includes('session_entries_fts'))
  assert.ok(sessionPlan, 'hasSessionPreFilter must also use two-stage post-LIMIT text hydration')

  // 3. Direct SQL parity & latency comparison against legacy pre-LIMIT hydration SQL on identical parameters
  store.db.prepare = origPrepare
  const ftsMatch = '"hw8" OR "homework-08" OR "ordinary-sampling"'
  const legacySql = `
    SELECT e.id, e.type, e.timestamp, e.from_id as "from", e.text, e.metadata, e.agent_id, e.task_id,
           (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = e.id) as "to_json",
           NULL as snippet, events_fts.rank as fts_rank
    FROM events_fts
    CROSS JOIN events e ON e.id = events_fts.rowid
    WHERE (e.from_id = ?) AND events_fts MATCH ?
    ORDER BY events_fts.rank
    LIMIT ?
  `
  const optimizedSql = `
    SELECT e.id, e.type, e.timestamp, e.from_id as "from", e.text, e.metadata, e.agent_id, e.task_id,
           (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = e.id) as "to_json",
           NULL as snippet, f.fts_rank
    FROM (
      SELECT e.id, events_fts.rank AS fts_rank
      FROM events_fts
      CROSS JOIN events e ON e.id = events_fts.rowid
      WHERE (e.from_id = ?) AND events_fts MATCH ?
      ORDER BY events_fts.rank
      LIMIT ?
    ) f
    CROSS JOIN events e ON e.id = f.id
  `
  const legacyStmt = origPrepare(legacySql)
  const optStmt = origPrepare(optimizedSql)

  const tLegacy0 = performance.now()
  const legacyRows = legacyStmt.all('fleet:skip', ftsMatch, 200)
  const legacyMs = performance.now() - tLegacy0

  const tOpt0 = performance.now()
  const optRows = optStmt.all('fleet:skip', ftsMatch, 200)
  const optMs = performance.now() - tOpt0

  t.diagnostic(`prefilter SQL benchmark (2,500 overflow rows -> LIMIT 200): legacyMs=${legacyMs.toFixed(2)}ms, optimizedMs=${optMs.toFixed(2)}ms`)
  assert.deepEqual(
    optRows.map(r => [r.id, r.to_json, r.text.length, r.metadata.length]),
    legacyRows.map(r => [r.id, r.to_json, r.text.length, r.metadata.length]),
    'post-LIMIT hydration must return identical candidate rows, recipients, and payloads',
  )
  assert.ok(optMs < legacyMs, `expected two-stage SQL (${optMs.toFixed(2)}ms) to beat pre-LIMIT hydration (${legacyMs.toFixed(2)}ms)`)
})
