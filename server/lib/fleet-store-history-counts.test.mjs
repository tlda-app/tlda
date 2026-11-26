import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FleetStoreClient } from './fleet-store-client.mjs'

test('slowest history runtime carries counts from that query and its own enqueue-to-start time', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-history-counts-'))
  const client = new FleetStoreClient(join(dir, 'fleet.db'), { taskDoc: false })
  t.after(async () => { await client.close(); rmSync(dir, { recursive: true, force: true }) })
  await client.ready()
  const who = 'fleet:fixture'
  const timestamp = '2026-01-01T00:00:00.000Z'
  await client.insertEventRecord({ type: 'chat', from: who, text: 'fixture message', timestamp }, { notify: false })
  const blocks = [
    { agentIds: [] },
    { agentIds: [who], from: '2027-01-01' }, // clipped by the cursor
    { agentIds: [who, who] }, // one distinct member
    { agentIds: Array.from({ length: 501 }, (_, i) => 'fleet:fixture-' + i) },
    ...Array.from({ length: 50 }, () => ({ agentIds: [who, 'fleet:other'] })),
  ]
  const page = client.queryChatHistoryBlocks({ blocks, before: '2026-02-01', beforeId: 2, limit: 17 })
  const [[id, { queuedAt }]] = client._pending
  const reply = new Promise(resolve => {
    const listener = msg => {
      if (msg.id !== id) return
      client._worker.off('message', listener)
      resolve(msg)
    }
    client._worker.on('message', listener)
  })
  assert.equal((await page).length, 1)
  const msg = await reply
  const byMethod = client.queueStats().byMethod
  const { slowestHistory, runMaxMs } = byMethod.queryChatHistoryBlocks
  assert.deepEqual(slowestHistory, {
    blocks: 52, singletonBlocks: 1, splitBlocks: 1, totalMembers: 602, minMembers: 1, maxMembers: 501,
    chunks: 53, batches: 2, pageLimit: 17, rowsReturned: 1,
    hasBefore: 1, hasRowCursor: 1, startedAtUnixMs: Math.floor(performance.timeOrigin + msg.startedAt),
    queueToStartMs: msg.startedAt - queuedAt, runMs: msg.runMs,
  })
  assert.equal(runMaxMs, msg.runMs)
  assert.ok(slowestHistory.queueToStartMs >= 0)
  assert.equal(byMethod.insertEventRecord.slowestHistory, undefined)

  // Capture the empty request too, independently of which request runs slower.
  const emptyReply = new Promise(resolve => client._worker.once('message', resolve))
  assert.deepEqual(await client.queryChatHistoryBlocks({ blocks: [] }), [])
  const second = await emptyReply
  assert.deepEqual(second.historyCounts, {
    blocks: 0, singletonBlocks: 0, splitBlocks: 0, totalMembers: 0, minMembers: 0, maxMembers: 0,
    chunks: 0, batches: 0, pageLimit: 50, rowsReturned: 0,
    hasBefore: 0, hasRowCursor: 0,
  })
  const worst = client.queueStats().byMethod.queryChatHistoryBlocks.slowestHistory
  assert.equal(worst.runMs, Math.max(msg.runMs, second.runMs))
  assert.equal(worst.blocks, second.runMs > msg.runMs ? 0 : 52)
  const slowestReply = second.runMs > msg.runMs ? second : msg
  assert.equal(worst.startedAtUnixMs, Math.floor(performance.timeOrigin + slowestReply.startedAt))

  for (const [cursor, hasBefore] of [
    [{ before: timestamp }, 1],
    [{ before: timestamp, beforeId: 0 }, 1],
    [{ before: timestamp, beforeId: '2' }, 1],
    [{ beforeId: 2 }, 0],
  ]) {
    const reply = new Promise(resolve => client._worker.once('message', resolve))
    const rows = await client.queryChatHistoryBlocks({ blocks: [{ agentIds: [who] }], ...cursor })
    assert.equal(rows.length, hasBefore ? 0 : 1)
    const { historyCounts } = await reply
    assert.equal(historyCounts.hasBefore, hasBefore)
    assert.equal(historyCounts.hasRowCursor, 0)
  }

  // The normal error remains on the RPC. Its detail and invalid input never
  // become part of the queue sample, and a failed read has no rowsReturned.
  const failedReply = new Promise(resolve => client._worker.once('message', resolve))
  await assert.rejects(client.queryChatHistoryBlocks({ blocks: [{ agentIds: [who] }], limit: 'invalid' }))
  assert.deepEqual((await failedReply).historyCounts, {
    blocks: 1, singletonBlocks: 1, splitBlocks: 0, totalMembers: 1, minMembers: 1, maxMembers: 1,
    chunks: 1, batches: 1, hasBefore: 0, hasRowCursor: 0,
  })
})
