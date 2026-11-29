import assert from 'node:assert/strict'
import test from 'node:test'

import { EXHAUSTED_SEAT_POLICY, flattenAvailableSpawnModels, seatUsageLines, seatUsageSummary } from './spawn-model-options.mjs'
import { resolveFreshSpawnAvailabilityModels } from '../server/lib/spawn-availability-models.mjs'

const NOW = Date.parse('2026-11-29T12:00:00Z')
const HOUR = 3_600_000

test('a seat reads as what is left of its tightest window and when that window resets', () => {
  const ok = seatUsageSummary({ status: 'ok', windows: [
    { name: '5h', usedPercent: 40, resetsAtMs: NOW + 2 * HOUR + 10 * 60_000 },
    { name: 'weekly', usedPercent: 85, resetsAtMs: NOW + 50 * HOUR },
  ] }, NOW)
  assert.deepEqual(ok, { exhausted: false, known: true, text: '15% left (weekly) · resets in 2d 2h', detail: '5h 40% used, weekly 85% used' })
  const exhausted = seatUsageSummary({ status: 'exhausted', windows: [{ name: 'weekly', usedPercent: 100, resetsAtMs: NOW + 3 * HOUR }] }, NOW)
  assert.deepEqual([exhausted.exhausted, exhausted.text], [true, 'exhausted · resets in 3h 0m'])
  const unknown = seatUsageSummary({ status: 'unknown', reason: 'this login cannot read usage (HTTP 403)' }, NOW)
  assert.deepEqual(unknown, { exhausted: false, known: false, text: 'usage unknown', detail: 'this login cannot read usage (HTTP 403)' })
  assert.equal(seatUsageSummary(null), null, 'no probe, no line')
})

const capabilities = {
  machine: 'mini',
  harnesses: {
    codex: { kind: 'codex', available: true, usage: { status: 'exhausted', windows: [{ name: 'weekly', usedPercent: 100, resetsAtMs: NOW + HOUR }] },
      models: [{ alias: 'gpt-6', id: 'gpt-6' }] },
    claude: { kind: 'claude', available: true, usage: { status: 'unknown', reason: 'no Claude login found where a launch reads it' },
      accounts: [{ name: 'team', ok: true, usage: { status: 'unknown', reason: 'this login cannot read usage (HTTP 403)' } }],
      models: [{ alias: 'opus', id: 'claude-opus-5-5' }] },
    goose: { kind: 'goose', available: false, models: [] },
  },
}

test('every available seat gets a line, each declared Claude account included, an exhausted one marked', () => {
  assert.deepEqual(seatUsageLines(capabilities, NOW), [
    '- codex: exhausted · resets in 1h 0m ⚠️',
    '- claude (login in place): usage unknown — no Claude login found where a launch reads it',
    '- claude account team: usage unknown — this login cannot read usage (HTTP 403)',
  ])
})

test('each model carries the seat it launches on, so a chooser can show it', () => {
  const { models } = flattenAvailableSpawnModels(capabilities)
  assert.equal(models.find(m => m.alias === 'gpt-6').usage.status, 'exhausted')
  assert.equal(models.find(m => m.alias === 'opus').usage.status, 'unknown')
})

test('an exhausted seat is warned about, not refused, until Skip decides', () => {
  assert.equal(EXHAUSTED_SEAT_POLICY, 'warn')
})

test('the Mint UI\'s request asks the daemon for usage, and only when asked', async () => {
  const sent = []
  const common = {
    userId: 'fleet:me',
    fleetStore: { getAgent: async () => ({ id: 'fleet:me' }), resolveAgent: async () => ({ id: 'fleet:me' }) },
    daemonConnections: new Map([['mini', {}]]),
    resolveSpawnMachine: async () => ({ machine_id: 'mini', env_name: 'testing', source: 'test' }),
    sendDaemonEphemeral: async (machine, op, params) => { sent.push(params); return capabilities },
    onDaemonMissing() {},
  }
  await resolveFreshSpawnAvailabilityModels({ ...common, usage: true })
  await resolveFreshSpawnAvailabilityModels(common)
  assert.deepEqual(sent.map(p => p.usage ?? false), [true, false], JSON.stringify(sent))
})
