// "<project> is not syncing because this checkout is on <branch>" is a
// standing condition: said once while it holds, again only when it changes or
// after it clears. The daemon remembers what it said only for its own life,
// and the server's dedup window is five minutes in memory, so every testing
// deploy restarted the daemon and said it again (bregman: 24 times in two
// days, at deploy times, not save times). The stored chat that said it is the
// record that outlives both processes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FleetStore } from './fleet-store.mjs'
import { createSyncWarningNotices } from './sync-warning-notices.mjs'
import { dispatchSyncWarning } from './test-support/dispatch-sync-warning.mjs'

const reason = head => `bregman is not syncing because this checkout is on ${head} rather than its work branch tlda/bregman. Run \`git checkout tlda/bregman\` to sync.`

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-standing-refusal-'))
  try { await fn(join(dir, 'fleet.db')) } finally { await rm(dir, { recursive: true, force: true }) }
}

// The server's notices over a real FleetStore, as unified-server builds them:
// nobody works on the project, so the app lane hears it.
function server(store, clock) {
  const notices = createSyncWarningNotices({
    fleetStore: store,
    sendDaemonEphemeral: async () => ({ outcomes: [] }),
    tellAppLane: async (text, metadata) => {
      const event = await store.share({ type: 'chat', from: 'fleet:tlda', to: 'fleet:oncall', text, metadata })
      return { event_ids: [event.id] }
    },
    now: () => clock.at,
  })
  // The daemon-warning handler's call for a `sync-refused:not-on-work-branch`.
  const refused = head => {
    const baseText = `⚠️ daemon sync error on **bregman**: ${reason(head)}`
    return notices.publish({ project: 'bregman', baseText, metadataType: 'daemon_warning', severity: 'critical', standing: `${baseText}\n` })
  }
  return { notices, refused }
}

function said(store) {
  return store.db.prepare(`SELECT text FROM events WHERE from_id = 'fleet:tlda' AND type = 'chat' ORDER BY id`).all().map(row => row.text)
}

test('an unchanged branch refusal is not said again after a daemon restart or a server restart', async () => {
  await withStore(async dbPath => {
    const clock = { at: Date.parse('2026-11-21T10:00:00Z') }
    let store = new FleetStore(dbPath, { taskDoc: false })
    store.upsertAgent({ id: 'fleet:oncall', friendly_name: 'on-call' })
    try {
      let { refused } = server(store, clock)
      await refused('refs/heads/main')
      assert.equal(said(store).length, 1, 'the first refusal is said')

      // A testing deploy an hour later restarts the daemon, which reports the
      // same refusal from a fresh process.
      clock.at += 60 * 60 * 1000
      await refused('refs/heads/main')
      assert.equal(said(store).length, 1, 'a restarted daemon does not say it again')

      // The server restarts too.
      store.close()
      store = new FleetStore(dbPath, { taskDoc: false })
      ;({ refused } = server(store, clock))
      clock.at += 60 * 60 * 1000
      await refused('refs/heads/main')
      assert.equal(said(store).length, 1, 'a restarted server does not say it again')
    } finally { store.close() }
  })
})

test('the refusal build card follows the standing warning through replay, restart, changes and recovery', async () => {
  await withStore(async dbPath => {
    const clock = { at: Date.now() }
    let store = new FleetStore(dbPath, { taskDoc: false })
    for (const id of ['fleet:oncall', 'fleet:writer', 'fleet:editor']) store.upsertAgent({ id, friendly_name: id.slice(6) })
    let { notices } = server(store, clock)
    const events = []
    const dispatch = msg => dispatchSyncWarning({ project: 'paper', ...msg }, notices,
      (type, payload) => events.push({ type, ...payload }))
    const refused = (message, actor = 'fleet:writer', warning = 'sync-refused:not-on-work-branch') =>
      dispatch({ type: 'daemon-warning', warning, severity: 'critical', message, actor })
    const cardReasons = () => events.filter(event => event.type === 'build-card').map(event => {
      assert.equal(event.name, 'paper')
      assert.equal(event.syncRefused, true)
      return event.buildFailed
    })
    const main = 'checkout is on main', draft = 'checkout is on draft', changed = 'checkout head is detached'
    const failure = message => `nothing was built, because the save did not reach the project: ${message}`
    try {
      await refused(main)
      assert.deepEqual(cardReasons(), [failure(main)])
      clock.at += 60 * 60 * 1000
      await refused(main) // a restarted daemon reports the still-parked checkout
      store.close()
      store = new FleetStore(dbPath, { taskDoc: false })
      ;({ notices } = server(store, clock))
      await refused(main)
      assert.deepEqual(cardReasons(), [failure(main)], 'both restart replays leave the original card alone')
      assert.equal(events.filter(e => e.type === 'sync-changed').length, 3, 'every refusal still invalidates sync state')

      await refused(draft)
      await refused(draft, 'fleet:editor')
      await refused(changed, 'fleet:editor')
      await dispatch({ type: 'daemon-sync-ok' })
      await refused(changed, 'fleet:editor')
      assert.deepEqual(cardReasons(), [main, draft, draft, changed, changed].map(failure))
      const warningsFor = id => store.db.prepare(`SELECT e.text FROM events e JOIN recipients r ON e.id=r.event_id
        WHERE r.agent_id=? AND json_extract(e.metadata, '$.type')='daemon_warning' ORDER BY e.id`).all(id).map(row => row.text)
      const text = message => `⚠️ daemon sync error on **paper**: ${message}`
      assert.deepEqual(warningsFor('fleet:writer'), [main, draft].map(text))
      assert.deepEqual(warningsFor('fleet:editor'), [draft, changed, changed].map(text))
      assert.ok(warningsFor('fleet:oncall').includes(text(changed)), 'the ordinary fallback is still told')

      await refused('other refusal', 'fleet:writer', 'sync-refused:WrongHead')
      await refused('other refusal', 'fleet:writer', 'sync-refused:WrongHead')
      assert.deepEqual(cardReasons().slice(5), Array(2).fill(failure('other refusal')), 'non-standing refusal cards are still per occurrence')
    } finally { store.close() }
  })
})

test('a changed head, or a recovery and a new refusal, is said again', async () => {
  await withStore(async dbPath => {
    const clock = { at: Date.parse('2026-11-21T10:00:00Z') }
    let store = new FleetStore(dbPath, { taskDoc: false })
    store.upsertAgent({ id: 'fleet:oncall', friendly_name: 'on-call' })
    try {
      let { notices, refused } = server(store, clock)
      await refused('refs/heads/main')
      clock.at += 60 * 60 * 1000
      await refused('refs/heads/draft')
      assert.equal(said(store).length, 2, 'a different head is a new state')

      // Back on the work branch: the daemon sends daemon-sync-ok.
      await notices.clearStanding?.('bregman')
      store.close()
      store = new FleetStore(dbPath, { taskDoc: false })
      ;({ notices, refused } = server(store, clock))
      clock.at += 60 * 60 * 1000
      await refused('refs/heads/draft')
      assert.equal(said(store).length, 3, 'the same head after a recovery is a new state, across a server restart')
      clock.at += 60 * 60 * 1000
      await refused('refs/heads/draft')
      assert.equal(said(store).length, 3, 'and is then said once')
      assert.match(said(store)[2], /refs\/heads\/draft/)
    } finally { store.close() }
  })
})

// fleet.db maintenance creates the index; the store does not. The statement
// here is the one handed to maintenance, verbatim.
const STANDING_INDEX = `CREATE INDEX IF NOT EXISTS idx_events_standing_sync_warning ON events(from_id, json_extract(metadata, '$.docName'), timestamp DESC, id DESC) WHERE type = 'chat' AND metadata LIKE '%"standing":%'`

test('the lookup works without the standing index, and uses it once maintenance creates it', async () => {
  await withStore(async dbPath => {
    const clock = { at: Date.parse('2026-11-21T10:00:00Z') }
    let store = new FleetStore(dbPath, { taskDoc: false })
    store.upsertAgent({ id: 'fleet:oncall', friendly_name: 'on-call' })
    try {
      const indexed = () => store.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_standing_sync_warning'`).get()
      assert.equal(indexed(), undefined, 'the store does not create the index')
      const { refused } = server(store, clock)
      await refused('refs/heads/main')
      assert.match(store.getLatestStandingSyncWarning('bregman')?.metadata?.standing || '', /refs\/heads\/main/, 'found without the index')

      store.db.exec(STANDING_INDEX)
      // The store notices the maintenance index at open, so a restart (or a
      // deploy's restart) picks it up; until then the walk covers lookups.
      store.close()
      store = new FleetStore(dbPath, { taskDoc: false })
      const sqls = []
      const prepare = store.db.prepare.bind(store.db)
      store.db.prepare = sql => { sqls.push(sql); return prepare(sql) }
      assert.match(store.getLatestStandingSyncWarning('bregman')?.metadata?.standing || '', /refs\/heads\/main/, 'found with the index')
      store.db.prepare = prepare
      const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sqls.at(-1)}`).all('bregman').map(row => row.detail).join('\n')
      assert.match(plan, /USING INDEX idx_events_standing_sync_warning/, plan)
    } finally { store.close() }
  })
})

test('the no-index lookup plan walks fleet:tlda rows newest-first, never the whole event table', async () => {
  await withStore(async dbPath => {
    const clock = { at: Date.parse('2026-11-21T10:00:00Z') }
    const store = new FleetStore(dbPath, { taskDoc: false })
    store.upsertAgent({ id: 'fleet:oncall', friendly_name: 'on-call' })
    try {
      const { refused } = server(store, clock)
      await refused('refs/heads/main')
      const sqls = []
      const prepare = store.db.prepare.bind(store.db)
      store.db.prepare = sql => { sqls.push(sql); return prepare(sql) }
      store.getLatestStandingSyncWarning('bregman')
      store.db.prepare = prepare
      const params = Array((sqls.at(-1).match(/\?/g) || []).length).fill('bregman')
      const plan = store.db.prepare(`EXPLAIN QUERY PLAN ${sqls.at(-1)}`).all(...params).map(row => row.detail).join('\n')
      assert.doesNotMatch(plan, /SCAN events/, `no bare table scan without the index:\n${plan}`)
      assert.match(plan, /SEARCH events USING (COVERING )?INDEX idx_events_from/, `the walk rides a from_id index:\n${plan}`)
      assert.match(plan, /CO-ROUTINE|MATERIALIZE/i, `the window is bounded in a subquery before filtering:\n${plan}`)
    } finally { store.close() }
  })
})

test('a standing warning older than the walk window reads as none', async () => {
  await withStore(async dbPath => {
    const clock = { at: Date.parse('2026-11-21T10:00:00Z') }
    const store = new FleetStore(dbPath, { taskDoc: false })
    store.upsertAgent({ id: 'fleet:oncall', friendly_name: 'on-call' })
    try {
      const { refused } = server(store, clock)
      await refused('refs/heads/main')
      const base = Date.now()
      // 26,000 newer fleet:tlda chats bury the standing past the 25,000-row
      // walk window. Missing it proves the lookup examined at most the
      // window, not the table: a full scan would find it.
      const insert = store.db.prepare(`INSERT INTO events (type, timestamp, from_id, text, metadata) VALUES ('chat', ?, 'fleet:tlda', 'filler', '{}')`)
      store.db.transaction(() => {
        for (let i = 1; i <= 26000; i++) insert.run(new Date(base + i * 1000).toISOString())
      })()
      assert.equal(store.getLatestStandingSyncWarning('bregman'), null, 'a standing past the window reads as none')
    } finally { store.close() }
  })
  await withStore(async dbPath => {
    const clock = { at: Date.parse('2026-11-21T10:00:00Z') }
    const store = new FleetStore(dbPath, { taskDoc: false })
    store.upsertAgent({ id: 'fleet:oncall', friendly_name: 'on-call' })
    try {
      const { refused } = server(store, clock)
      await refused('refs/heads/main')
      const base = Date.now()
      const insert = store.db.prepare(`INSERT INTO events (type, timestamp, from_id, text, metadata) VALUES ('chat', ?, 'fleet:tlda', 'filler', '{}')`)
      store.db.transaction(() => {
        for (let i = 1; i <= 100; i++) insert.run(new Date(base + i * 1000).toISOString())
      })()
      assert.match(store.getLatestStandingSyncWarning('bregman')?.metadata?.standing || '', /refs\/heads\/main/, 'a standing inside the window is found')
    } finally { store.close() }
  })
})

test('with the maintenance index present the lookup pins it', async () => {
  await withStore(async dbPath => {
    const clock = { at: Date.parse('2026-11-21T10:00:00Z') }
    let store = new FleetStore(dbPath, { taskDoc: false })
    store.upsertAgent({ id: 'fleet:oncall', friendly_name: 'on-call' })
    try {
      const { refused } = server(store, clock)
      await refused('refs/heads/main')
      store.db.exec(STANDING_INDEX)
      // The store checks for the maintenance index once, at open.
      store.close()
      store = new FleetStore(dbPath, { taskDoc: false })
      const sqls = []
      const prepare = store.db.prepare.bind(store.db)
      store.db.prepare = sql => { sqls.push(sql); return prepare(sql) }
      assert.match(store.getLatestStandingSyncWarning('bregman')?.metadata?.standing || '', /refs\/heads\/main/, 'found with the index')
      store.db.prepare = prepare
      assert.match(sqls.at(-1), /INDEXED BY idx_events_standing_sync_warning/, 'the indexed path pins the index')
    } finally { store.close() }
  })
})

test('daemon-sync-ok reads the store once per project until a standing notice is said', async () => {
  await withStore(async dbPath => {
    const clock = { at: Date.parse('2026-11-21T10:00:00Z') }
    const store = new FleetStore(dbPath, { taskDoc: false })
    store.upsertAgent({ id: 'fleet:oncall', friendly_name: 'on-call' })
    try {
      let lookups = 0
      const lookup = store.getLatestStandingSyncWarning.bind(store)
      store.getLatestStandingSyncWarning = project => { lookups++; return lookup(project) }
      const { notices, refused } = server(store, clock)
      // An equal-tree settle sends daemon-sync-ok every time.
      for (let i = 0; i < 5; i++) await notices.clearStanding('bregman')
      assert.equal(lookups, 1, 'repeated sync-ok with nothing standing reads the store once')

      await refused('refs/heads/main')
      lookups = 0
      for (let i = 0; i < 5; i++) await notices.clearStanding('bregman')
      assert.equal(lookups, 1, 'after a standing notice, the next sync-ok reads and clears it, once')
      assert.ok(lookup('bregman').metadata.standingCleared, 'and the stored notice is cleared')
      clock.at += 60 * 60 * 1000
      await refused('refs/heads/main')
      assert.equal(said(store).length, 2, 'so the same refusal after the recovery is said')
    } finally { store.close() }
  })
})
