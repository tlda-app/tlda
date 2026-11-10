import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import express from 'express'
import { createDataDiskHealth, diskHealthConfig, requireBuildDiskRoom } from './data-disk-health.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { FleetStoreClient } from './fleet-store-client.mjs'
const configDir = await mkdtemp(join(tmpdir(), 'disk-health-test-'))
await writeFile(join(configDir, 'server.yaml'), '{}\n')
process.env.TLDA_CONFIG_DIR = configDir
after(() => rm(configDir, { recursive: true, force: true }))
const { createFleetRouter } = await import('../routes/fleet.mjs')

let fixtureSequence = 0
function fixture({ enabled = true, failSend = false, statePath = join(configDir, `state-${++fixtureSequence}.json`) } = {}) {
  let free = 24e9, fail = false
  const sent = [], paths = [], errors = []
  const monitor = createDataDiskHealth({
    dbPath: '/isolated/data/fleet.db', config: { alertsEnabled: enabled },
    statePath, log: { error: message => errors.push(message) },
    now: () => new Date('2026-01-01T00:00:00Z'),
    measure: async p => { paths.push(p); if (fail) throw new Error('/secret/path: EIO'); return { bavail: free, bsize: 1, blocks: 200e9 } },
    sendChat: async payload => { sent.push(payload); if (failSend) throw new Error('unconfirmed insert') },
  })
  return { monitor, sent, paths, errors, statePath, free: n => { free = n }, fail: b => { fail = b } }
}

test('measures database volume, preserves route fields and sanitizes failure over HTTP', async () => {
  const f = fixture()
  const app = express()
  app.use(createFleetRouter({ fleetStore: {}, daemonConnections: new Map([['example:testing', {}]]),
    requireOperationRead: (_q, _r, next) => next(), diskHealth: f.monitor.snapshot }))
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const get = async () => (await fetch(`http://127.0.0.1:${server.address().port}/api/health`)).json()
  try {
    assert.equal((await get()).disk.status, 'pending')
    await f.monitor.check()
    assert.deepEqual(f.paths, ['/isolated/data/fleet.db'])
    const health = await get()
    assert.equal(health.ok, true)
    assert.equal(health.store, 'up')
    assert.deepEqual(health.machines, ['example:testing'])
    assert.deepEqual(health.disk, { volume: 'server-data', status: 'ok', freeBytes: 24e9, totalBytes: 200e9,
      observedAt: '2026-01-01T00:00:00.000Z', lastAlert: null })
    f.fail(true); await f.monitor.check()
    const failed = await get()
    assert.equal(failed.ok, true)
    assert.equal(failed.disk.status, 'unavailable')
    assert.equal(failed.disk.freeBytes, null)
    assert.equal(failed.disk.totalBytes, null)
    assert.doesNotMatch(JSON.stringify(failed), /secret|isolated|EIO/)
    assert.equal(f.sent.length, 0)
  } finally { await new Promise(resolve => server.close(resolve)) }
})

test('crossings deduplicate independently and rearm only above each threshold', async () => {
  const f = fixture()
  for (const free of [24e9, 18e9, 18e9, 8e9, 8e9, 10e9, 8e9]) { f.free(free); await f.monitor.check() }
  assert.deepEqual(f.sent.map(p => p.metadata.thresholdBytes), [20e9, 10e9])
  f.fail(true); await f.monitor.check(); f.fail(false); await f.monitor.check()
  assert.equal(f.sent.length, 2)
  for (const free of [12e9, 8e9, 22e9, 8e9]) { f.free(free); await f.monitor.check() }
  assert.deepEqual(f.sent.map(p => p.metadata.thresholdBytes), [20e9, 10e9, 10e9, 20e9, 10e9])
  assert.ok(f.sent.every(p => p.from === 'fleet:tlda' && p.to === 'app-pm'))
})

test('first startup below both thresholds alerts immediately; restarts preserve that episode', async () => {
  const first = fixture(); first.free(8e9)
  first.monitor.start(); first.monitor.start(); await first.monitor.check()
  await first.monitor.check(); first.monitor.stop()
  assert.equal(first.sent.length, 2)
  const restarted = fixture({ statePath: first.statePath }); restarted.free(8e9)
  await restarted.monitor.check()
  assert.equal(restarted.sent.length, 0, 'the same low-space episode does not re-alert after restart')
  restarted.free(22e9); await restarted.monitor.check(); restarted.monitor.stop()
  const crossing = fixture({ statePath: first.statePath }); crossing.free(8e9)
  await crossing.monitor.check()
  assert.deepEqual(crossing.sent.map(p => p.metadata.thresholdBytes), [20e9, 10e9], 'a persisted recovery rearms the actual next crossing')
})

test('uncertain sends remain latched across restarts', async () => {
  const first = fixture({ failSend: true }); first.free(8e9)
  await first.monitor.check()
  assert.equal(first.sent.length, 2)
  const restarted = fixture({ statePath: first.statePath }); restarted.free(8e9)
  await restarted.monitor.check()
  assert.equal(restarted.sent.length, 0, 'restart does not replay an uncertain attempted alert')
})

test('invalid or unwritable state is visible and cannot produce unlatchable alerts', async () => {
  const invalid = fixture(); invalid.free(8e9)
  await writeFile(invalid.statePath, '{broken')
  await invalid.monitor.check()
  assert.equal(invalid.sent.length, 0)
  assert.equal(invalid.monitor.snapshot().lastAlert.status, 'state-unavailable')
  assert.equal(invalid.errors.length, 1)
  const unwritable = fixture()
  await unwritable.monitor.check() // Restore the absent state while above thresholds.
  await mkdir(unwritable.statePath) // A directory cannot be replaced by the state file.
  unwritable.free(8e9); await unwritable.monitor.check()
  assert.equal(unwritable.sent.length, 0)
  assert.equal(unwritable.monitor.snapshot().lastAlert.status, 'state-unavailable')
  await rm(unwritable.statePath, { recursive: true })
  await unwritable.monitor.check()
  assert.equal(unwritable.sent.length, 2, 'failed persistence did not falsely latch in-memory state')
})

test('unconfirmed sends latch before dispatch and never flood on repeated checks', async () => {
  const f = fixture({ failSend: true }); f.free(8e9)
  await Promise.all(Array.from({ length: 20 }, () => f.monitor.check()))
  assert.equal(f.paths.length, 1, 'concurrent checks share one filesystem operation')
  for (let i = 0; i < 20; i++) await f.monitor.check()
  assert.equal(f.sent.length, 2)
  assert.equal(f.monitor.snapshot().lastAlert.status, 'unconfirmed')
  f.free(22e9); await f.monitor.check(); f.free(8e9); await f.monitor.check()
  assert.equal(f.sent.length, 4)
})

test('alerts are on unless switched off; invalid metrics and configuration fail safely', async () => {
  assert.deepEqual(diskHealthConfig(), { intervalMs: 60_000, alertsEnabled: true })
  for (const intervalMs of [0, 29_999, 3_600_001, NaN, null, '60000']) assert.throws(() => diskHealthConfig({ intervalMs }))
  assert.throws(() => diskHealthConfig({ alertsEnabled: 'true' }))
  assert.throws(() => validateServerConfigTopLevel({ diskHealth: { intervalMs: 1 } }))
  assert.throws(() => validateServerConfigTopLevel({ diskHealth: { unknown: true } }))
  assert.throws(() => diskHealthConfig(null))
  assert.deepEqual(validateServerConfigTopLevel({ diskHealth: { alertsEnabled: false } }).diskHealth, { alertsEnabled: false })
  const f = fixture({ enabled: false }); f.free(8e9); await f.monitor.check()
  assert.equal(f.sent.length, 0)
  f.free(NaN); await f.monitor.check()
  assert.equal(f.monitor.snapshot().status, 'unavailable')
})

test('worker reports its opened database path and real statfs can measure that file', async () => {
  const dbPath = join(configDir, 'isolated-fleet.db')
  const store = new FleetStoreClient(dbPath)
  try {
    await store.ready()
    assert.equal(store.resolvedDbPath, dbPath)
    const monitor = createDataDiskHealth({ dbPath: store.resolvedDbPath })
    await monitor.check()
    const disk = monitor.snapshot()
    assert.equal(disk.status, 'ok')
    assert.ok(disk.totalBytes >= disk.freeBytes)
    assert.ok(disk.totalBytes > 0)
  } finally { await store.close() }
})

test('no build starts below the floor, and the refusal carries the measurement', async () => {
  const measure = free => async () => ({ bavail: free, bsize: 1, blocks: 200e9 })
  await requireBuildDiskRoom('/isolated/projects', measure(10e9))
  await assert.rejects(requireBuildDiskRoom('/isolated/projects', measure(9.4e9)), /9\.4 GB free .* below the 10 GB build floor/)
})

test('state saved under the old thresholds rearms both new ones', async () => {
  const f = fixture(); f.free(8e9)
  await writeFile(f.statePath, JSON.stringify({ version: 1, armed: [5e9] }) + '\n')
  await f.monitor.check()
  assert.deepEqual(f.sent.map(p => p.metadata.thresholdBytes), [20e9, 10e9])
})
