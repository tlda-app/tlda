import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { FleetStore } from './fleet-store.mjs'
import { checkMintRule } from './mint-rule.mjs'

test('the mint rule resolves the configured owner through the human identity resolver', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-mint-owner-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    for (const [id, friendly_name, human, labels] of [
      ['fleet:skip', 'skip', true, []],
      ['fleet:writer', 'writer', false, ['project:paper']],
      ['fleet:reviewer', 'reviewer', false, []],
      ['fleet:other-human', 'other-human', true, []],
      ['fleet:principal-001', 'principal', true, []],
    ]) {
      await store.upsertAgent({ id, friendly_name, human, labels, dead: false,
        registered_at: '2026-11-24T00:00:00.000Z', last_seen: '2026-11-24T00:00:00.000Z' })
    }
    const instruction = await store.share({ type: 'chat', from: 'fleet:skip', to: 'fleet:writer', text: 'Send your report to the reviewer.' })
    const sender = await store.getAgent('fleet:writer')
    const check = (owner, text, recipientIds = ['fleet:reviewer']) => checkMintRule({
      sender, recipientIds, text, store, isPaperProject: async () => true, owner,
      // The pre-repair server synthesized this id from the configured name.
      // Retain it here so this test reproduces that exact failure on main.
      ownerId: `fleet:${owner}`,
    })
    for (const owner of ['skip', 'Skip', 'SKIP', '@Skip', 'fleet:skip']) {
      await t.test(`instruction is accepted for configured owner ${owner}`, async () => {
        assert.deepEqual(await check(owner, `Report.\non: chat#${instruction.id}`), { ok: true, instruction: instruction.id })
      })
    }
    await t.test('the resolved human id need not be derived from the configured name', async () => {
      const event = await store.share({ type: 'chat', from: 'fleet:principal-001', to: 'fleet:writer', text: 'Send the report.' })
      assert.deepEqual(await check('Principal', `on: chat#${event.id}`), { ok: true, instruction: event.id })
    })
    await t.test('another human or agent cannot supply the owner instruction', async () => {
      for (const from of ['fleet:other-human', 'fleet:writer']) {
        const event = await store.share({ type: 'chat', from, to: 'fleet:writer', text: 'Send the report.' })
        assert.match((await check('Skip', `on: chat#${event.id}`)).error, /not from Skip/)
      }
    })
    await t.test('a missing owner, absent instruction and non-chat event still refuse', async () => {
      assert.equal((await check('missing-person', `on: chat#${instruction.id}`)).ok, false)
      assert.match((await check('Skip', 'Report.')).error, /You didn't mint it/)
      const event = await store.share({ type: 'source-edit', from: 'fleet:skip', to: 'fleet:writer', text: 'Edit.' })
      assert.match((await check('Skip', `on: chat#${event.id}`)).error, /not a chat message/)
    })
    await t.test('the owner can still be reached without an instruction', async () => {
      assert.deepEqual(await check('Skip', 'Status.', ['fleet:skip']), { ok: true })
    })
  } finally {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
