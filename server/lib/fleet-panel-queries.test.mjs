import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FleetStore } from './fleet-store.mjs'
import { FleetStoreClient } from './fleet-store-client.mjs'
import { chatCounterpartsForCandidates, agentActivityPage } from './fleet-panel-queries.mjs'
import { isActualFleetActivity } from './fleet-event-activity.mjs'

const timestamp = '2026-11-15T10:00:00.000Z'
const earlier = '2026-11-14T10:00:00.000Z'
function fixture(hasFromType = true) {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE events(id INTEGER PRIMARY KEY, type TEXT, timestamp TEXT, from_id TEXT, text TEXT, metadata TEXT);
    CREATE TABLE recipients(event_id INTEGER, agent_id TEXT, timestamp TEXT, PRIMARY KEY(event_id, agent_id));
    CREATE INDEX idx_events_from ON events(from_id, timestamp DESC);
    CREATE INDEX idx_recipients_agent_ts ON recipients(agent_id, timestamp DESC);`)
  if (hasFromType) db.exec('CREATE INDEX idx_events_from_type_ts ON events(from_id, type, timestamp DESC, id DESC)')
  const event = db.prepare('INSERT INTO events(type,timestamp,from_id,text,metadata) VALUES(?,?,?,?,?)')
  const recipient = db.prepare('INSERT OR IGNORE INTO recipients VALUES(?,?,?)')
  const add = (type, from, to = [], meta = {}, text = '', at = timestamp) => {
    const id = event.run(type, at, from, text, JSON.stringify(meta)).lastInsertRowid
    for (const target of to) recipient.run(id, target, at)
    return id
  }
  return { db, add }
}

for (const hasFromType of [true, false]) test(`candidate chat probes preserve directions and semantics (optional index ${hasFromType})`, () => {
  const { db, add } = fixture(hasFromType)
  try {
    add('chat', 'human', ['outgoing', 'group', 'hibernating', 'outgoing'])
    add('chat', 'human', ['outgoing'])
    add('chat', 'incoming', ['human'])
    add('chat', 'human', ['human'])
    for (const type of ['activity', 'system', 'delegate', 'amend']) add(type, 'human', ['nonchat'])
    add('chat', 'other-human', ['unrelated'])
    const candidates = ['incoming', 'outgoing', 'group', 'hibernating', 'human', 'nonchat', 'unrelated', 'missing', 'outgoing']
    assert.deepEqual(chatCounterpartsForCandidates(db, 'human', candidates, hasFromType).sort(), ['group', 'hibernating', 'incoming', 'outgoing'])
    assert.deepEqual(chatCounterpartsForCandidates(db, 'human', [], hasFromType), [])
    assert.throws(() => chatCounterpartsForCandidates(db, 'human', Array.from({ length: 11 }, (_, i) => `a${i}`), hasFromType), { status: 400 })
    const late = add('chat', 'late', [])
    db.prepare('INSERT INTO recipients VALUES(?,?,?)').run(late, 'human', timestamp)
    assert.deepEqual(chatCounterpartsForCandidates(db, 'human', ['late'], hasFromType), ['late'], 'late recipients are read from current history without a projection')
  } finally { db.close() }
})

test('activity raw budget holds across dense timestamp ties and does not return false absence on a full synthetic page', () => {
  const { db, add } = fixture()
  try {
    for (let i = 0; i < 750; i++) add('activity', 'hibernating', [], { synthetic: true })
    add('chat', 'hibernating', [], {}, 'real text must never cross worker', earlier)
    const options = { since: earlier, until: timestamp, limit: 250 }
    let cursor = null
    const cursors = []
    for (let i = 0; i < 3; i++) {
      const page = agentActivityPage(db, 'hibernating', { ...options, cursor })
      assert.equal(page.matched, false)
      assert.equal(page.matchedAt, null)
      assert.equal(page.rawRows, 250)
      assert.ok(page.nextCursor)
      cursor = page.nextCursor
      cursors.push(cursor.id)
    }
    assert.deepEqual(cursors, [250, 500, 750])
    const found = agentActivityPage(db, 'hibernating', { ...options, cursor })
    assert.deepEqual(found, { matched: true, matchedAt: earlier, nextCursor: null, rawRows: 1 })
    assert.deepEqual(agentActivityPage(db, 'missing', { since: null, until: null }), { matched: false, matchedAt: null, nextCursor: null, rawRows: 0 })
    assert.throws(() => agentActivityPage(db, 'hibernating', { limit: 251 }), { status: 400 })
  } finally { db.close() }
})

test('bounded activity uses exact writer predicate, including persisted string metadata and word boundaries', () => {
  const { db, add } = fixture()
  try {
    add('login', 'agent')
    for (const synthetic of [true, 1, 'false', [], {}]) add('activity', 'agent', [], { synthetic })
    add('activity', 'agent', [], JSON.stringify({ synthetic: true }))
    for (const period of ['session', 'usage', 'weekly', '5-hour']) add('activity', 'agent', [], { tool: '_text' }, ` \nYOU’VE hit your ${period} limit.`)
    const excluded = agentActivityPage(db, 'agent', { since: null, until: null })
    assert.equal(excluded.matched, false)
    assert.equal(excluded.nextCursor, null)
    add('activity', 'agent', [], { tool: '_text' }, "You've hit your session limitations")
    assert.equal(agentActivityPage(db, 'agent').matched, true)
    assert.equal(isActualFleetActivity('activity', { tool: 'other' }, "You've hit your usage limit"), true)
    assert.equal(isActualFleetActivity('activity', { synthetic: 0 }, ''), true)
    // The harness's current wording (Nov 23): a usage-limit refusal is not activity.
    assert.equal(isActualFleetActivity('activity', { tool: '_text' }, "You've hit your 5-hour limit · resets 7am (America/New_York)"), false)
  } finally { db.close() }
})

test('activity interval includes earlier action despite later action, excludes receipt and returns exact matchedAt', () => {
  const { db, add } = fixture()
  try {
    add('chat', 'agent', [], {}, '', earlier)
    add('chat', 'agent')
    add('chat', 'someone', ['recipient-only'], {}, '', earlier)
    assert.equal(agentActivityPage(db, 'agent', { since: earlier, until: earlier }).matchedAt, earlier)
    assert.equal(agentActivityPage(db, 'recipient-only', { since: earlier, until: timestamp }).matched, false)
    assert.equal(agentActivityPage(db, 'agent', { since: timestamp, until: null }).matchedAt, timestamp)
    assert.equal(agentActivityPage(db, 'agent', { since: null, until: earlier }).matchedAt, earlier)
  } finally { db.close() }
})

test('new APIs cross the real store worker, baseline index fallback works, and no event body leaves it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-panel-worker-'))
  const path = join(dir, 'fleet.db')
  let client
  try {
    const store = new FleetStore(path, { taskDoc: false })
    store.db.exec('DROP INDEX idx_events_from_type_ts')
    const eventId = store.db.prepare('INSERT INTO events(type,timestamp,from_id,text,metadata) VALUES(?,?,?,?,?)').run('chat', earlier, 'incoming', 'private event body', '{}').lastInsertRowid
    store.db.prepare('INSERT INTO recipients(event_id,agent_id,timestamp) VALUES(?,?,?)').run(eventId, 'human', earlier)
    store.close()
    client = new FleetStoreClient(path, { taskDoc: false })
    assert.deepEqual(await client.getChatCounterpartIdsForCandidates('human', ['incoming']), ['incoming'])
    assert.deepEqual(await client.getAgentActivityPage('incoming', { since: null, until: null }), { matched: true, matchedAt: earlier, nextCursor: null, rawRows: 1 })
    await assert.rejects(client.getAgentActivityPage('incoming', { limit: 251 }), { status: 400 })
  } finally {
    if (client) await client.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
