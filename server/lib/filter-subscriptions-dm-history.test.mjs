// A DM buried behind a busy viewer's other traffic must page all the way back
// to its first message, through the real store and the real history walker.
//
// The history walker and its SQL are the server half of the chat panel's
// scrollback. A DM with a quiet agent sits under thousands of the viewer's own
// newer events — other conversations, and non-chat rows addressed to the
// viewer (task updates, receipts) that share the recipients index. Both used
// to stop the walk early: the first page came back empty with no cursor the
// panel could page from, and a recipient read padded with non-chat rows was
// taken for the end of history.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { FleetStore } from './fleet-store.mjs'
import { createFilterSubscriptions } from './filter-subscriptions.mjs'

const VIEWER = 'fleet:viewer'
const TARGET = 'fleet:quiet'
const OTHERS = Array.from({ length: 6 }, (_, i) => `fleet:busy${i}`)
const DM_COUNT = 120
const NOISE = 15_000

function seed(store) {
  store.upsertAgent({ id: VIEWER, friendly_name: 'viewer', human: true })
  store.upsertAgent({ id: TARGET, friendly_name: 'quiet' })
  for (const id of OTHERS) store.upsertAgent({ id, friendly_name: id.slice(6) })
  const insert = store.db.prepare(
    'INSERT INTO events (type, timestamp, from_id, text, metadata, task_id, agent_id) VALUES (?, ?, ?, ?, NULL, NULL, NULL)')
  const recipient = store.db.prepare(
    'INSERT OR IGNORE INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 1)')
  let ms = Date.parse('2026-01-01T00:00:00.000Z')
  const at = () => new Date(ms += 1000).toISOString()
  const dmIds = []
  store.db.transaction(() => {
    // The whole DM, oldest first, alternating direction.
    for (let i = 0; i < DM_COUNT; i++) {
      const ts = at()
      const [from, to] = i % 2 ? [TARGET, VIEWER] : [VIEWER, TARGET]
      const id = insert.run('chat', ts, from, `dm #${i + 1}`).lastInsertRowid
      recipient.run(id, to, ts)
      dmIds.push(Number(id))
    }
    // Then a busy viewer's newer life: conversations with other agents, and
    // runs of non-chat rows addressed to the viewer.
    for (let i = 0; i < NOISE; i++) {
      const ts = at()
      const other = OTHERS[i % OTHERS.length]
      if (i % 3 === 0) {
        const id = insert.run('task_update', ts, other, `noise ${i}`).lastInsertRowid
        recipient.run(id, VIEWER, ts)
      } else {
        const [from, to] = i % 2 ? [other, VIEWER] : [VIEWER, other]
        const id = insert.run('chat', ts, from, `noise ${i}`).lastInsertRowid
        recipient.run(id, to, ts)
      }
    }
  })()
  return dmIds
}

function walker(store) {
  return createFilterSubscriptions({
    getAgentsByIds: async ids => store.getAgentsByIds(ids),
    loadMembershipSpans: async (labels, bounds) => store.filterMembershipSpans(labels, bounds),
  })
}

// The server's queryPage, verbatim in shape (unified-server.mjs subscribe-filter).
const queryPage = store => ({ before, beforeId, blocks, agentIds, limit }) =>
  blocks?.length
    ? store.queryChatHistoryBlocks({ blocks, before, beforeId, limit, order: 'desc', continuation: true })
    : store.queryChatHistory({ before, agents: agentIds || [], limit, order: 'desc' })

test('a DM buried behind 15,000 newer events pages back to message #1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-dm-history-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    const dmIds = seed(store)
    const subs = walker(store)
    const filter = [[['dm', TARGET]]]
    subs.subscribe({}, 's1', filter, { humanId: VIEWER, humanName: 'viewer' })

    // The client's paging contract: the boundary is the oldest row held, and a
    // page that holds nothing continues from the cursor the server reported.
    const held = []
    let before = null
    let requests = 0
    let page
    do {
      page = await subs.history(filter, {
        humanId: VIEWER, humanName: 'viewer', limit: 50, before, queryPage: queryPage(store),
      })
      requests++
      held.unshift(...page.events.slice().reverse())
      const boundary = held.length ? held[0].timestamp : null
      before = page.events.length ? boundary : page.nextCursor
      assert.ok(requests < 400, 'paging must make progress and end')
    } while (page.hasMore)

    assert.deepEqual(held.map(e => Number(e.id)), dmIds, 'every DM message, in order, nothing else')
    assert.equal(held[0].text, 'dm #1')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the first page of a buried DM is not empty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-dm-history-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    const dmIds = seed(store)
    const subs = walker(store)
    const filter = [[['dm', TARGET]]]
    const page = await subs.history(filter, {
      humanId: VIEWER, humanName: 'viewer', limit: 50, queryPage: queryPage(store),
    })
    assert.deepEqual(page.events.map(e => Number(e.id)).reverse(), dmIds.slice(-50))
    assert.equal(page.hasMore, true)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a recipient read padded with non-chat rows is not the end of history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-dm-history-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    store.upsertAgent({ id: VIEWER, friendly_name: 'viewer', human: true })
    const insert = store.db.prepare(
      'INSERT INTO events (type, timestamp, from_id, text, metadata, task_id, agent_id) VALUES (?, ?, ?, ?, NULL, NULL, NULL)')
    const recipient = store.db.prepare(
      'INSERT OR IGNORE INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 1)')
    let ms = Date.parse('2026-01-01T00:00:00.000Z')
    const at = () => new Date(ms += 1000).toISOString()
    store.db.transaction(() => {
      // Older chats the viewer SENT (the sender arm), then one chat TO the
      // viewer (the recipient arm), then more non-chat rows to the viewer than
      // a page holds. The recipient arm's page is all non-chat; the sender arm
      // reaches below the one chat. Testing the type inside the arm skipped it.
      for (let i = 0; i < 100; i++) insert.run('chat', at(), VIEWER, `sent ${i}`)
      const ts = at()
      recipient.run(insert.run('chat', ts, 'fleet:someone', 'old').lastInsertRowid, VIEWER, ts)
      for (let i = 0; i < 80; i++) {
        const t = at()
        recipient.run(insert.run('task_update', t, 'fleet:someone', `u${i}`).lastInsertRowid, VIEWER, t)
      }
    })()
    const blocks = [{ from: null, to: null, agentIds: [VIEWER] }]
    let before = null
    const kept = []
    for (let i = 0; i < 20; i++) {
      const rows = store.queryChatHistoryBlocks({ blocks, before, limit: 50, order: 'desc', continuation: true })
      if (!rows.length) break
      for (const row of rows) if (!row._skipped) kept.push(row)
      before = rows[rows.length - 1].timestamp
    }
    assert.deepEqual(kept.map(r => r.text),
      ['old', ...Array.from({ length: 100 }, (_, i) => `sent ${99 - i}`)])
    // Without the continuation flag the store still returns only chat rows.
    const plain = store.queryChatHistoryBlocks({ blocks, limit: 50, order: 'desc' })
    assert.ok(plain.every(row => row.type === 'chat'))
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('history crosses tied rows, including skipped reads and a name change at the cursor', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-tied-history-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const start = '2026-01-01T00:00:00.000Z'
  const boundary = '2026-01-02T00:00:00.000Z'
  const former = 'fleet:former'
  for (const id of [former, TARGET]) store.upsertAgent({ id, friendly_name: id, registered_at: start })
  const name = store.db.prepare('INSERT INTO name_history (fleet_id, friendly_name, from_ts, to_ts) VALUES (?, ?, ?, ?)')
  name.run(former, 'reviewer', start, boundary)
  name.run(TARGET, 'reviewer', boundary, null)
  const event = store.db.prepare('INSERT INTO events (type, timestamp, from_id, text) VALUES (?, ?, ?, ?)')
  const recipient = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp) VALUES (?, ?, ?)')
  const expected = [Number(event.run('chat', start, former, 'old owner').lastInsertRowid)]
  for (let i = 0; i < 23; i++) {
    expected.push(Number(event.run('chat', boundary, TARGET, 'current owner').lastInsertRowid))
    event.run('chat', boundary, former, 'outside membership')
    const noise = event.run('task_update', boundary, VIEWER, 'skip').lastInsertRowid
    recipient.run(noise, TARGET, boundary)
  }
  // Enough addressed noise to fill more than one bounded read without a match.
  for (let i = 0; i < 9; i++) {
    const id = event.run('task_update', boundary, VIEWER, 'skip').lastInsertRowid
    recipient.run(id, TARGET, boundary)
  }
  const subs = walker(store)
  const filter = [[['from', 'reviewer']]]
  // Page size pinned to the window: this walks the empty-page cursor path,
  // which the HISTORY_PAGE_FLOOR read size would otherwise step over here.
  const options = { limit: 4, maxPasses: 1, pageFloor: 1, queryPage: queryPage(store) }
  const held = []
  let before = null
  let beforeId = null
  let emptyPages = 0
  for (let i = 0; i < 40; i++) {
    const page = await subs.history(filter, { ...options, before, beforeId })
    held.push(...page.events.map(row => row.id))
    if (!page.hasMore) break
    if (!page.events.length) emptyPages++
    const oldest = page.events.at(-1)
    before = oldest?.timestamp ?? page.nextCursor
    const nextId = oldest?.id ?? page.nextCursorId
    assert.ok(beforeId == null || nextId < beforeId, 'strict progress within the tied timestamp')
    beforeId = nextId
  }
  assert.ok(emptyPages >= 2)
  assert.deepEqual(held, [...expected].reverse())
  const legacyPage = await subs.history(filter, { ...options, before: boundary })
  assert.deepEqual(legacyPage.events.map(row => row.id), expected.slice(0, 1))
})

test('multi-recipient scrollback returns each eligible event once across ties and batch boundaries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-recipient-pages-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const first = '2026-01-01T00:00:00.000Z'
  const tie = '2026-01-02T00:00:00.000Z'
  const members = [VIEWER, TARGET]
  const insert = store.db.prepare('INSERT INTO events (timestamp, from_id, type) VALUES (?, ?, ?)')
  const receive = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp) VALUES (?, ?, ?)')
  const expected = []
  store.db.transaction(() => {
    for (let i = 0; i < 2048; i++) {
      const ts = i < 256 ? first : tie
      const id = Number(insert.run(ts, i < 256 ? VIEWER : 'fleet:external', 'chat').lastInsertRowid)
      expected.push(id)
      receive.run(id, VIEWER, ts)
      if (i % 4 === 0) receive.run(id, TARGET, ts)
      if (i % 13 === 0) receive.run(id, 'fleet:third', ts)
      insert.run(ts, 'fleet:outside', 'chat')
    }
  })()
  expected.reverse()
  const limit = 50

  await t.test('panel subscription history', async () => {
    const subs = walker(store)
    const filter = members.map(id => [['to', id]])
    const seen = []
    let before = null
    let beforeId = null
    do {
      const page = await subs.history(filter, { limit, before, beforeId, queryPage: queryPage(store) })
      assert.deepEqual(page.events.map(r => r.id), expected.slice(seen.length, seen.length + limit))
      seen.push(...page.events.map(r => r.id))
      if (!page.hasMore) break
      before = page.nextCursor
      beforeId = page.nextCursorId
      assert.equal(beforeId, seen.at(-1))
    } while (seen.length <= expected.length)
    assert.deepEqual(seen, expected)
  })

  // 51 disjoint intervals force multiple SQL batches. The newest interval
  // also crosses the 500-member cutoff, with a real recipient in each chunk.
  const edges = Array.from({ length: 50 }, (_, i) => new Date(Date.parse(first) + (i + 1) * 1000).toISOString())
  const splitMembers = [...members, ...Array.from({ length: 498 }, (_, i) => 'fleet:filler-' + i), 'fleet:third']
  const intervals = [null, ...edges].map((from, i) => ({
    from, to: edges[i] ?? null, agentIds: i === edges.length ? splitMembers : members,
  }))
  for (const [label, blocks] of [['one block', [{ agentIds: members }]], ['split batches', intervals]]) {
    for (const order of ['asc', 'desc']) {
      await t.test(label + ' ' + order, () => {
        let cursor = null
        const seen = []
        for (let offset = 0; offset <= expected.length; offset += limit) {
          const rows = store.queryChatHistoryBlocks({
            blocks, order, limit, before: cursor?.timestamp, beforeId: cursor?.id, continuation: true,
          })
          const newestFirst = order === 'asc' ? rows.reverse() : rows
          assert.deepEqual(newestFirst.map(r => r.id), expected.slice(offset, offset + limit))
          seen.push(...newestFirst.map(r => r.id))
          cursor = newestFirst.at(-1)
        }
        assert.deepEqual(seen, expected)
        assert.deepEqual(store.queryChatHistoryBlocks({
          blocks, order, limit, before: cursor.timestamp, beforeId: cursor.id,
        }), [])
      })
    }
  }
})
