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
