import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import express from 'express'
import { createDataDiskHealth, diskHealthConfig } from './data-disk-health.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { FleetStoreClient } from './fleet-store-client.mjs'
const configDir = await mkdtemp(join(tmpdir(), 'disk-health-test-'))
await writeFile(join(configDir, 'server.yaml'), '{}\n')
process.env.TLDA_CONFIG_DIR = configDir
after(() => rm(configDir, { recursive: true, force: true }))
const { createFleetRouter } = await import('../routes/fleet.mjs')

function fixture({ enabled = true, failSend = false } = {}) {
  let free = 12e9, fail = false
  const sent = [], paths = []
  const monitor = createDataDiskHealth({
    dbPath: '/isolated/data/fleet.db', config: { alertsEnabled: enabled },
    now: () => new Date('2026-01-01T00:00:00Z'),
    measure: async p => { paths.push(p); if (fail) throw new Error('/secret/path: EIO'); return { bavail: free, bsize: 1, blocks: 100e9 } },
    sendChat: async payload => { sent.push(payload); if (failSend) throw new Error('unconfirmed insert') },
  })
  return { monitor, sent, paths, free: n => { free = n }, fail: b => { fail = b } }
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
    assert.deepEqual(health.disk, { volume: 'server-data', status: 'ok', freeBytes: 12e9, totalBytes: 100e9,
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
  for (const free of [12e9, 9e9, 9e9, 4e9, 4e9, 5e9, 4e9]) { f.free(free); await f.monitor.check() }
  assert.deepEqual(f.sent.map(p => p.metadata.thresholdBytes), [10e9, 5e9])
  f.fail(true); await f.monitor.check(); f.fail(false); await f.monitor.check()
  assert.equal(f.sent.length, 2)
  for (const free of [6e9, 4e9, 11e9, 4e9]) { f.free(free); await f.monitor.check() }
  assert.deepEqual(f.sent.map(p => p.metadata.thresholdBytes), [10e9, 5e9, 5e9, 10e9, 5e9])
  assert.ok(f.sent.every(p => p.from === 'fleet:tlda' && p.to === 'app-owner-night | chief-mini-opus'))
})

test('startup below both thresholds attempts once; restart starts a new episode', async () => {
  for (let restart = 0; restart < 2; restart++) {
    const f = fixture(); f.free(4e9)
    f.monitor.start(); f.monitor.start(); await f.monitor.check()
    await f.monitor.check(); f.monitor.stop()
    assert.equal(f.sent.length, 2)
  }
})

test('unconfirmed sends latch before dispatch and never flood on repeated checks', async () => {
  const f = fixture({ failSend: true }); f.free(4e9)
  await Promise.all(Array.from({ length: 20 }, () => f.monitor.check()))
  assert.equal(f.paths.length, 1, 'concurrent checks share one filesystem operation')
  for (let i = 0; i < 20; i++) await f.monitor.check()
  assert.equal(f.sent.length, 2)
  assert.equal(f.monitor.snapshot().lastAlert.status, 'unconfirmed')
  f.free(11e9); await f.monitor.check(); f.free(4e9); await f.monitor.check()
  assert.equal(f.sent.length, 4)
})

test('default is measurement only; invalid metrics and configuration fail safely', async () => {
  assert.deepEqual(diskHealthConfig(), { intervalMs: 60_000, alertsEnabled: false })
  for (const intervalMs of [0, 29_999, 3_600_001, NaN, null, '60000']) assert.throws(() => diskHealthConfig({ intervalMs }))
  assert.throws(() => diskHealthConfig({ alertsEnabled: 'true' }))
  assert.throws(() => validateServerConfigTopLevel({ diskHealth: { intervalMs: 1 } }))
  assert.throws(() => validateServerConfigTopLevel({ diskHealth: { unknown: true } }))
  assert.throws(() => diskHealthConfig(null))
  assert.deepEqual(validateServerConfigTopLevel({ diskHealth: { alertsEnabled: false } }).diskHealth, { alertsEnabled: false })
  const f = fixture({ enabled: false }); f.free(4e9); await f.monitor.check()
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
