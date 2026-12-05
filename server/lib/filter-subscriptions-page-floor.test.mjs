// A small history window reads pages of at least HISTORY_PAGE_FLOOR rows.
//
// The walk keeps reading until it holds `limit` matching rows, and it used to
// read `limit` rows per pass. A 1-row subscription whose filter rejects most of
// what its blocks return -- `to: viewer` also reads everything the viewer SENT
// -- paid one full store query per rejected row, up to 25, and gave up
// (truncated) behind a run of 25 of the viewer's own messages. The reply must
// not change: same rows, same hasMore, same cursor, wherever the old walk
// finished.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { FleetStore } from './fleet-store.mjs'
import { createFilterSubscriptions, HISTORY_PAGE_FLOOR } from './filter-subscriptions.mjs'

const VIEWER = 'fleet:viewer'
const OTHER = 'fleet:other'

function withStore(seedRuns, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-page-floor-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  store.upsertAgent({ id: VIEWER, friendly_name: 'viewer', human: true })
  store.upsertAgent({ id: OTHER, friendly_name: 'other' })
  const insert = store.db.prepare(
    'INSERT INTO events (type, timestamp, from_id, text, metadata, task_id, agent_id) VALUES (?, ?, ?, ?, NULL, NULL, NULL)')
  const recipient = store.db.prepare(
    'INSERT OR IGNORE INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 1)')
  let ms = Date.parse('2026-01-01T00:00:00.000Z')
  const at = () => new Date(ms += 1000).toISOString()
  const matching = []
  store.db.transaction(() => {
    // Each run: `sent` of the viewer's own messages (rejected by `to: viewer`),
    // then `received` messages to the viewer (kept). Oldest first.
    for (const { sent, received } of seedRuns) {
      for (let i = 0; i < sent; i++) {
        const ts = at()
        recipient.run(insert.run('chat', ts, VIEWER, 'sent').lastInsertRowid, OTHER, ts)
      }
      for (let i = 0; i < received; i++) {
        const ts = at()
        const id = insert.run('chat', ts, OTHER, 'received').lastInsertRowid
        recipient.run(id, VIEWER, ts)
        matching.push(Number(id))
      }
    }
  })()
  const subs = createFilterSubscriptions({
    getAgentsByIds: async ids => store.getAgentsByIds(ids),
    loadMembershipSpans: async (labels, bounds) => store.filterMembershipSpans(labels, bounds),
  })
  const queryPage = ({ before, beforeId, blocks, agentIds, limit }) =>
    blocks?.length
      ? store.queryChatHistoryBlocks({ blocks, before, beforeId, limit, order: 'desc', continuation: true })
      : store.queryChatHistory({ before, agents: agentIds || [], limit, order: 'desc' })
  return Promise.resolve(fn({ subs, queryPage, matching })).finally(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
}

const filter = [[['to', VIEWER]]]
const contract = page => ({
  ids: page.events.map(e => Number(e.id)), hasMore: page.hasMore,
  nextCursor: page.nextCursor, nextCursorId: page.nextCursorId, truncated: page.truncated,
})

test('a 1-row window behind a run of the viewer\'s own messages takes one pass, not one per row', async () => {
  await withStore([{ sent: 0, received: 3 }, { sent: 20, received: 0 }], async ({ subs, queryPage, matching }) => {
    const page = await subs.history(filter, { humanId: VIEWER, humanName: 'viewer', limit: 1, queryPage })
    assert.deepEqual(page.events.map(e => Number(e.id)), matching.slice(-1))
    assert.equal(page.reads, 1, 'one page of the floor size reaches past 20 rejected rows')
    assert.equal(page.pageSize, HISTORY_PAGE_FLOOR)
    assert.equal(page.truncated, false)
  })
})

test('the reply is exactly what a page of `limit` rows gives, for every window and through every page', async () => {
  // Rejection runs short enough that the old one-window-per-pass walk always
  // finishes within maxPasses, so the two walks must agree everywhere.
  const runs = [{ sent: 3, received: 2 }, { sent: 7, received: 1 }, { sent: 1, received: 4 }, { sent: 12, received: 3 },
    { sent: 0, received: 2 }, { sent: 9, received: 1 }, { sent: 4, received: 5 }, { sent: 6, received: 0 }]
  await withStore(runs, async ({ subs, queryPage, matching }) => {
    for (const limit of [1, 2, 5, 10, 60]) {
      const walk = async pageFloor => {
        const pages = []
        let before = null
        let beforeId = null
        for (let n = 0; n < 100; n++) {
          const page = await subs.history(filter, { humanId: VIEWER, humanName: 'viewer', limit, before, beforeId, queryPage, pageFloor })
          pages.push(contract(page))
          if (!page.hasMore) break
          const oldest = page.events.at(-1)
          before = oldest ? oldest.timestamp : page.nextCursor
          beforeId = oldest ? Number(oldest.id) : page.nextCursorId
        }
        return pages
      }
      const floored = await walk(HISTORY_PAGE_FLOOR)
      const perWindow = await walk(1)
      assert.deepEqual(floored, perWindow, `window ${limit}`)
      assert.deepEqual(floored.flatMap(p => p.ids).sort((a, b) => a - b), matching, `window ${limit} pages through every match`)
    }
  })
})
