import assert from 'node:assert/strict'
import test from 'node:test'

import { createPresenceContext, describePresence } from './presence-context.mjs'

const SKIP = { id: 'fleet:skip', friendly_name: 'Skip' }

const OTHER = { id: 'fleet:other', friendly_name: 'Other' }

function harness({ human = SKIP, here = true, since = null, viewing = null, nowMs = 100_000 } = {}) {
  const state = { human, here, since, viewing, nowMs, lookups: 0 }
  const ctx = createPresenceContext({
    liveHumans: async () => [SKIP, OTHER],
    lookupHuman: async () => { state.lookups += 1; return state.human?.id ?? null },
    isHere: () => state.here,
    presenceSince: () => state.since,
    viewingFor: () => state.viewing,
    now: () => state.nowMs,
  })
  return { state, ctx }
}

test('here with a viewing record names the document, page and age', () => {
  const { line } = describePresence({
    name: 'Skip',
    here: true,
    viewing: { doc: 'balancing-act', version: 'a1b2c3', page: 43, updatedAt: 92_000 },
    nowMs: 100_000,
  })
  assert.equal(line, '[presence] Skip is here (browser open), viewing balancing-act@a1b2c3 p43; reported 8 s ago.')
})

test('a chat with this agent on screen and his last input are reported', () => {
  const viewing = { doc: 'deck', page: 3, chatTargetsInView: ['fleet:a'], lastInputAt: 60_000, updatedAt: 97_000 }
  assert.equal(
    describePresence({ name: 'Skip', here: true, viewing, agentId: 'fleet:a', nowMs: 100_000 }).line,
    '[presence] Skip is here (browser open), viewing deck p3; chat with you in view; last input 40 s ago, reported 3 s ago.',
  )
  assert.equal(
    describePresence({ name: 'Skip', here: true, viewing, agentId: 'fleet:b', nowMs: 100_000 }).line,
    '[presence] Skip is here (browser open), viewing deck p3; last input 40 s ago, reported 3 s ago.',
  )
})

test('bringing this agent\'s chat into view is a change; more input alone is not', async () => {
  const { state, ctx } = harness({ viewing: { doc: 'deck', chatTargetsInView: [], lastInputAt: 1 } })
  assert.ok(await ctx.lineFor('fleet:a'))
  state.viewing = { doc: 'deck', chatTargetsInView: [], lastInputAt: 50_000 }
  assert.equal(await ctx.lineFor('fleet:a'), null)
  state.viewing = { doc: 'deck', chatTargetsInView: ['fleet:a'], lastInputAt: 50_000 }
  assert.match(await ctx.lineFor('fleet:a'), /chat with you in view/)
})

test('here without a viewing record still says here: quiet reading counts', () => {
  assert.equal(describePresence({ name: 'Skip', here: true, nowMs: 0 }).line, '[presence] Skip is here (browser open).')
})

test('away gives the time he left and drops any stale viewing record', async () => {
  const { ctx } = harness({ here: false, since: Date.parse('2026-11-09T16:02:00Z'), viewing: { doc: 'old-doc' } })
  assert.equal(await ctx.lineFor('fleet:a', { force: true }), '[presence] Skip is away (no app connection since 16:02 UTC).')
})

test('a tool call gets the line only when it changed; ages alone are not a change', async () => {
  const { state, ctx } = harness({ viewing: { doc: 'deck', page: 1, updatedAt: 99_000 } })
  assert.match(await ctx.lineFor('fleet:a'), /viewing deck p1; reported 1 s ago/)
  state.nowMs += 30_000
  assert.equal(await ctx.lineFor('fleet:a'), null)
  state.viewing = { doc: 'deck', page: 2, updatedAt: 129_000 }
  assert.match(await ctx.lineFor('fleet:a'), /viewing deck p2/)
  state.here = false
  assert.match(await ctx.lineFor('fleet:a'), /is away/)
})

test('turn start and session start always get the line', async () => {
  const { ctx } = harness()
  assert.ok(await ctx.lineFor('fleet:a'))
  assert.equal(await ctx.lineFor('fleet:a'), null)
  assert.equal(await ctx.lineFor('fleet:a', { force: true }), '[presence] Skip is here (browser open).')
})

test('each agent has its own delivery record', async () => {
  const { ctx } = harness()
  assert.ok(await ctx.lineFor('fleet:a'))
  assert.ok(await ctx.lineFor('fleet:b'))
})

test('an agent that has spoken with no human gets nothing', async () => {
  const { ctx } = harness({ human: null })
  assert.equal(await ctx.lineFor('fleet:a', { force: true }), null)
})

test('the message history is read once per agent; later messages keep the human current', async () => {
  const { state, ctx } = harness({ human: null })
  assert.equal(await ctx.lineFor('fleet:a', { force: true }), null)
  assert.equal(await ctx.lineFor('fleet:a', { force: true }), null)
  assert.equal(state.lookups, 1)

  await ctx.observe({ type: 'chat', from_id: 'fleet:peer', recipients: ['fleet:a'] })
  assert.equal(await ctx.lineFor('fleet:a', { force: true }), null)

  await ctx.observe({ type: 'chat', from_id: OTHER.id, recipients: ['fleet:a'] })
  assert.match(await ctx.lineFor('fleet:a', { force: true }), /^\[presence\] Other is here/)

  await ctx.observe({ type: 'report', from_id: 'fleet:a', recipients: [SKIP.id] })
  assert.match(await ctx.lineFor('fleet:a', { force: true }), /^\[presence\] Skip is here/)

  await ctx.observe({ type: 'task_done', from_id: 'fleet:a', recipients: [OTHER.id] })
  assert.match(await ctx.lineFor('fleet:a', { force: true }), /^\[presence\] Skip is here/)
  assert.equal(state.lookups, 1)
})

test('the last input is the newest across his tabs when the server reports it', () => {
  const viewing = { doc: 'deck', lastInputAt: 1_000, lastInputAtAny: 60_000, updatedAt: 97_000 }
  assert.equal(
    describePresence({ name: 'Skip', here: true, viewing, agentId: 'fleet:b', nowMs: 100_000 }).line,
    '[presence] Skip is here (browser open), viewing deck; last input 40 s ago, reported 3 s ago.',
  )
})
