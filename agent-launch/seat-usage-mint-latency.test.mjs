// A mint reads the seat reading its daemon holds and never waits on a probe.
// Measured live on testing (#10965495): every delegate mint waited up to 10 s
// on a spawn-availability probe with usage, and `tlda agent models` took
// 10-27 s, because the reading was fetched, not read. The availability probe
// alone took 7.5 s on the Mini at load 16.
import assert from 'node:assert/strict'
import test from 'node:test'
import { cachedSeatUsage, probeSpawnAvailability } from './availability.mjs'
import { createSeatUsageCache } from './provider-usage.mjs'

const SLOW_MS = 1500
const slowSeats = () => new Promise(resolve => setTimeout(() => resolve([{ harness: 'codex', account: null, status: 'exhausted', windows: [{ name: 'weekly', usedPercent: 100, resetsAtMs: null }] }]), SLOW_MS))
const run = async (command, args = []) => (command === 'zsh' && /command -v codex/.test(args[1] || '') ? { ok: true, stdout: '/bin/codex\n' } : { ok: false, stdout: '' })

test('what the mint path read before: a usage probe waits on the slowest provider', async () => {
  const usageCache = createSeatUsageCache()
  const t = Date.now()
  await probeSpawnAvailability({ env: {}, usage: true, usageWaitMs: Infinity, deps: { config: { permissionProfiles: {} }, run, collectSeatUsage: slowSeats, usageCache } })
  assert.ok(Date.now() - t >= SLOW_MS - 50, `${Date.now() - t}ms`)
})

test('what the mint path reads now: the held reading at once, refreshed behind it', async () => {
  const cache = createSeatUsageCache()
  let probes = 0
  const probe = ({ usage }) => { probes++; return cache(slowSeats, { waitMs: Infinity }) }
  let t = Date.now()
  const first = cachedSeatUsage({ cache, probe })
  assert.ok(Date.now() - t < 50, `${Date.now() - t}ms`)
  assert.deepEqual(first, { ok: true, seats: null }, 'nothing held yet: no warning, and no wait')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(probes, 1, 'one background refresh started')
  cachedSeatUsage({ cache, probe })
  assert.equal(probes, 1, 'no second refresh while one is running')
  await new Promise(resolve => setTimeout(resolve, SLOW_MS + 100))
  t = Date.now()
  const later = cachedSeatUsage({ cache, probe })
  assert.ok(Date.now() - t < 50)
  assert.equal(later.seats[0].status, 'exhausted', 'the refreshed reading is what the next mint reads')
})
