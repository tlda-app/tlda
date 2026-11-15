import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'

import { parseMessageFilter } from '../../shared/fleet-labels.mjs'
import { FleetStore } from './fleet-store.mjs'
import { agentNodesInMessageFilter, compileMessageFilterSql } from './message-filter-sql.mjs'
import { removeTempDir } from './test-support/remove-temp-dir.mjs'

// The spans each name in these filters stands for. Resolution is the server's
// job; the compiler only ever sees the answer. Both ends null is unconditional
// — an id names the same agent at every instant.
//
// `rotator` is the case the compiler exists to get right: ONE name, two agents,
// disjoint periods. `from:rotator` must return Skip's messages from before the
// handoff and the pm's from after it, and neither one's from the other's
// period. A compiler that flattened a name to its id set would return all of
// both, and every expression below would still pass.
const at = (id) => ({ id, from_ts: null, to_ts: null })
const HANDOFF = '2026-08-18T03:00:00Z'
const SPANS = {
  me: [at('fleet:me')],
  skip: [at('fleet:skip')],
  chief: [at('fleet:chief')],
  pm: [at('fleet:pm')],
  rotator: [
    { id: 'fleet:skip', from_ts: null, to_ts: HANDOFF },
    { id: 'fleet:pm', from_ts: HANDOFF, to_ts: null },
  ],
}

function annotate(expression) {
  const ast = parseMessageFilter(expression)
  for (const node of agentNodesInMessageFilter(ast)) {
    node.spans = SPANS[node.t === 'me' ? 'me' : node.v] || []
  }
  return ast
}

// The span test, transcribed from `agentSpanCovers`. An undated row is covered
// only by an unconditional span, which is also what SQL answers when every
// comparison against its NULL timestamp comes back NULL.
function covers(span, timestamp) {
  if (span.from_ts == null && span.to_ts == null) return true
  if (!timestamp) return false
  if (span.from_ts != null && timestamp < span.from_ts) return false
  if (span.to_ts != null && timestamp >= span.to_ts) return false
  return true
}

// A direct transcription of `matchesMessageNode` in unified-server, which is
// the authority for what a filter means. The compiler's whole job is to agree
// with this before the LIMIT instead of after it, so the test is the two
// answering the same question about the same rows.
function evaluate(node, row) {
  if (!node) return true
  const agent = (n, id) => {
    switch (n.t) {
      case 'lit':
      case 'me': return (n.spans || []).some(span => span.id === id && covers(span, row.timestamp))
      case 'and': return agent(n.l, id) && agent(n.r, id)
      case 'or': return agent(n.l, id) || agent(n.r, id)
      case 'not': return !agent(n.x, id)
      default: return false
    }
  }
  const anyRecipient = (n) => (row.recipients || []).some(id => agent(n, id))
  switch (node.t) {
    case 'from': return agent(node.x, row.from || null)
    case 'to': return anyRecipient(node.x)
    case 'lit':
    case 'me': return agent(node, row.from || null) || anyRecipient(node) || agent(node, row.agentId)
    case 'since': return !row.timestamp || row.timestamp >= node.v
    case 'before': return !row.timestamp || row.timestamp < node.v
    case 'type': return row.type === node.v || row.role === node.v
    case 'and': return evaluate(node.l, row) && evaluate(node.r, row)
    case 'or': return evaluate(node.l, row) || evaluate(node.r, row)
    case 'not': return !evaluate(node.x, row)
    default: return false
  }
}

const EVENTS = [
  { id: 1, type: 'chat', timestamp: '2026-08-18T01:00:00Z', from: 'fleet:skip', agentId: null, recipients: ['fleet:chief'] },
  { id: 2, type: 'chat', timestamp: '2026-08-18T02:00:00Z', from: 'fleet:skip', agentId: null, recipients: ['fleet:me'] },
  { id: 3, type: 'chat', timestamp: '2026-08-18T03:00:00Z', from: 'fleet:me', agentId: null, recipients: ['fleet:skip'] },
  { id: 4, type: 'chat', timestamp: '2026-08-18T04:00:00Z', from: 'fleet:chief', agentId: null, recipients: ['fleet:pm', 'fleet:me'] },
  { id: 5, type: 'report', timestamp: '2026-08-18T05:00:00Z', from: 'fleet:pm', agentId: 'fleet:pm', recipients: [] },
  { id: 6, type: 'chat', timestamp: '2026-08-18T06:00:00Z', from: null, agentId: null, recipients: [] },
  // Terminal speech: addressed to its author, which `<>` reaches through its
  // activity disjunct rather than through a recipient.
  { id: 7, type: 'activity', timestamp: '2026-08-18T00:30:00Z', from: 'fleet:skip', agentId: null, recipients: ['fleet:skip'] },
  { id: 8, type: 'activity', timestamp: '2026-08-18T08:00:00Z', from: 'fleet:pm', agentId: null, recipients: ['fleet:pm'] },
]

const SESSIONS = [
  { id: 11, agentId: 'fleet:chief', role: 'user', timestamp: '2026-08-18T01:30:00Z' },
  { id: 12, agentId: 'fleet:me', role: 'assistant', timestamp: '2026-08-18T02:30:00Z' },
  { id: 13, agentId: 'fleet:skip', role: 'user', timestamp: '2026-08-18T03:30:00Z' },
]

function freshDb() {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE events (id INTEGER PRIMARY KEY, type TEXT, timestamp TEXT, from_id TEXT, agent_id TEXT);
    CREATE TABLE recipients (event_id INTEGER, agent_id TEXT, PRIMARY KEY (event_id, agent_id));
    CREATE TABLE session_entries (id INTEGER PRIMARY KEY, agent_id TEXT, role TEXT, timestamp TEXT);
  `)
  const e = db.prepare('INSERT INTO events (id, type, timestamp, from_id, agent_id) VALUES (?,?,?,?,?)')
  const r = db.prepare('INSERT INTO recipients (event_id, agent_id) VALUES (?,?)')
  for (const row of EVENTS) {
    e.run(row.id, row.type, row.timestamp, row.from, row.agentId)
    for (const to of row.recipients) r.run(row.id, to)
  }
  const s = db.prepare('INSERT INTO session_entries (id, agent_id, role, timestamp) VALUES (?,?,?,?)')
  for (const row of SESSIONS) s.run(row.id, row.agentId, row.role, row.timestamp)
  return db
}

const EXPRESSIONS = [
  'from:skip',
  'to:me',
  'me <> skip',
  'me <> chief',
  'involving:skip',
  'skip',
  'from:skip & to:me',
  'from:skip | from:chief',
  'from:(skip | chief)',
  '!from:skip',
  'from:(!skip)',
  'to:(!me)',
  'from:(skip | chief) & !to:me',
  'from:chief & !to:pm',
  'type:chat & from:skip',
  'from:skip & since:2026-08-18T01:30:00Z',
  'from:skip & before:2026-08-18T01:30:00Z',
  'from:nobody-at-all',
  '!from:nobody-at-all',
  'from:rotator',
  'to:rotator',
  'involving:rotator',
  '!from:rotator',
  'rotator',
  'from:rotator & to:me',
  'from:(rotator | chief)',
  'from:rotator & since:2026-08-18T04:00:00Z',
]

test('the compiled SQL selects exactly the rows the evaluator matches', () => {
  const db = freshDb()
  try {
    for (const expression of EXPRESSIONS) {
      const ast = annotate(expression)
      const compiled = compileMessageFilterSql(ast, { spansFor: node => node.spans || [] })
      assert.ok(compiled, `"${expression}" did not compile`)

      const sqlEventIds = db.prepare(
        `SELECT e.id FROM events e WHERE ${compiled.events.sql} ORDER BY e.id`,
      ).all(...compiled.events.params).map(r => r.id)
      const jsEventIds = EVENTS.filter(row => evaluate(ast, row)).map(row => row.id)
      assert.deepEqual(sqlEventIds, jsEventIds, `events disagree for "${expression}"`)

      const sqlSessionIds = db.prepare(
        `SELECT s.id FROM session_entries s WHERE ${compiled.sessions.sql} ORDER BY s.id`,
      ).all(...compiled.sessions.params).map(r => r.id)
      // A session row has no sender and no recipients, which is what the
      // evaluator sees too.
      const jsSessionIds = SESSIONS
        .filter(row => evaluate(ast, { ...row, from: null, recipients: [] }))
        .map(row => row.id)
      assert.deepEqual(sqlSessionIds, jsSessionIds, `session rows disagree for "${expression}"`)
    }
  } finally {
    db.close()
  }
})

test('a LIMIT taken with the filter in the query returns matching rows, not leftovers', () => {
  const db = freshDb()
  try {
    // The defect this exists for: `from:skip` narrowed only to the id union —
    // every row involving Skip, in both directions — takes the newest rows of
    // THAT and lets the filter discard them afterwards. Rows 1, 2 and 3 all
    // involve Skip; only 1 and 2 are from him.
    const prefilterOnly = db.prepare(`
      SELECT e.id FROM events e
      WHERE (e.from_id = ? OR EXISTS (SELECT 1 FROM recipients rc WHERE rc.event_id = e.id AND rc.agent_id = ?))
      ORDER BY e.timestamp DESC LIMIT 2
    `).all('fleet:skip', 'fleet:skip').map(r => r.id)
    assert.deepEqual(prefilterOnly, [3, 2])
    const survivingTheFilter = prefilterOnly.filter(id => EVENTS.find(e => e.id === id).from === 'fleet:skip')
    assert.deepEqual(survivingTheFilter, [2], 'a page of 2 delivers 1 — the other slot went to a row the filter discards')

    // Same page budget, filter inside the query: 2 asked for, 2 matching rows
    // returned, and the older one is no longer hidden behind a discard.
    const ast = annotate('from:skip')
    const compiled = compileMessageFilterSql(ast, { spansFor: node => node.spans || [] })
    const withFilter = db.prepare(
      `SELECT e.id FROM events e WHERE ${compiled.events.sql} ORDER BY e.timestamp DESC LIMIT 2`,
    ).all(...compiled.events.params).map(r => r.id)
    assert.deepEqual(withFilter, [2, 1])
  } finally {
    db.close()
  }
})

test('an unresolvable name compiles to a predicate that matches nothing, not to everything', () => {
  const ast = annotate('from:nobody-at-all')
  const compiled = compileMessageFilterSql(ast, { spansFor: node => node.spans || [] })
  const db = freshDb()
  try {
    const ids = db.prepare(`SELECT e.id FROM events e WHERE ${compiled.events.sql}`).all(...compiled.events.params)
    assert.deepEqual(ids, [])
  } finally {
    db.close()
  }
})

test('an unsupported node refuses the whole filter rather than compiling part of it', () => {
  const ast = { t: 'and', l: { t: 'from', x: { t: 'lit', v: 'skip', ids: ['fleet:skip'] } }, r: { t: 'unknown-node' } }
  assert.equal(compileMessageFilterSql(ast, { spansFor: node => node.spans || [] }), null)
})

test('searchAll skips dead session_entries_fts scans when from:/to:/id: cannot match sessions, and keeps sessions otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-session-fts-skip-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    store.db.prepare(
      "INSERT INTO events (type, timestamp, from_id, agent_id, text) VALUES ('chat', '2026-08-18T01:00:00Z', 'fleet:skip', 'fleet:skip', 'read back the chapter')",
    ).run()
    store.db.prepare(
      "INSERT INTO events (type, timestamp, from_id, agent_id, text) VALUES ('report', '2026-08-18T02:00:00Z', 'fleet:pm', 'fleet:pm', 'read back report')",
    ).run()
    store.db.prepare(
      "INSERT INTO session_entries (agent_id, session_id, role, timestamp, text) VALUES ('fleet:skip', 'sess-1', 'user', '2026-08-18T03:00:00Z', 'read back in session transcript')",
    ).run()

    const prepared = []
    const origPrepare = store.db.prepare.bind(store.db)
    store.db.prepare = (sql) => {
      prepared.push(String(sql))
      return origPrepare(sql)
    }
    const touchedSessionFts = () => prepared.some(sql => sql.includes('session_entries_fts'))

    for (const expr of ['from:skip', 'to:me', 'id:1', 'from:skip & since:2026-08-18T00:00:00Z']) {
      prepared.length = 0
      const ast = annotate(expr === 'id:1' ? 'id:1' : expr)
      const compiled = compileMessageFilterSql(ast, { spansFor: n => n.spans || [] })
      assert.equal(compiled.sessions.sql, '0', `"${expr}" must fold sessions predicate to constant false`)
      store.searchAll('read back', { messageFilterAst: ast })
      assert.equal(touchedSessionFts(), false, `"${expr}" must skip session_entries_fts:\n${prepared.join('\n---\n')}`)
    }

    // Plain FTS, agent-scoped FTS, bare agent token, and negated sender all
    // admit session rows and must still query session_entries_fts.
    prepared.length = 0
    const plain = store.searchAll('read back')
    assert.equal(touchedSessionFts(), true, 'plain FTS must search session_entries_fts')
    assert.ok(plain.some(r => r.source === 'session'), 'plain FTS returns session hit')

    prepared.length = 0
    const agentScoped = store.searchAll('read back', { agent: ['fleet:skip'] })
    assert.equal(touchedSessionFts(), true, 'agent-scoped FTS must search session_entries_fts')
    assert.ok(agentScoped.some(r => r.source === 'session'), 'agent-scoped FTS returns session hit')

    prepared.length = 0
    const bareAgent = store.searchAll('read back', { messageFilterAst: annotate('skip') })
    assert.equal(touchedSessionFts(), true, 'bare agent token filter must search session_entries_fts')
    assert.ok(bareAgent.some(r => r.source === 'session'), 'bare agent token filter returns session hit')

    prepared.length = 0
    const negatedFrom = store.searchAll('read back', { messageFilterAst: annotate('!from:skip') })
    assert.equal(touchedSessionFts(), true, '!from:skip must search session_entries_fts')
    assert.ok(negatedFrom.some(r => r.source === 'session'), '!from:skip returns session hit')

    // Agent history path preserves `agentId` on mapped event rows so
    // post-filtering (`model:` / bare token owner check) sees the owner.
    const agentHistory = store.searchAll('', { agent: ['fleet:pm'], historyOnly: true, eventOnly: true })
    assert.equal(agentHistory[0]?.agentId, 'fleet:pm')
  } finally {
    store.close()
    removeTempDir(dir)
  }
})
