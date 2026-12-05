import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import express from 'express'
import { APP_LANE_ADDRESS } from './build-card-recipients.mjs'
import { createDataDiskHealth, diskHealthConfig } from './data-disk-health.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { FleetStoreClient } from './fleet-store-client.mjs'
import { createClientEvidenceStore } from './client-evidence-store.mjs'
const GiB = 1024 ** 3
const configDir = await mkdtemp(join(tmpdir(), 'disk-health-test-'))
await writeFile(join(configDir, 'server.yaml'), '{}\n')
process.env.TLDA_CONFIG_DIR = configDir
after(() => rm(configDir, { recursive: true, force: true }))
const { createFleetRouter } = await import('../routes/fleet.mjs')

let fixtureSequence = 0
// Lower the evidence floor for existing 10/5 GB tests; early-warning cases
// below pass the running store's floor explicitly.
function fixture({ enabled = true, failSend = false, nobodyOnCall = false, clientEvidenceMinFreeBytes = 0, totalBytes = 100e9, statePath = join(configDir, `state-${++fixtureSequence}.json`) } = {}) {
  let free = 12e9, fail = false
  const sent = [], paths = [], errors = []
  const monitor = createDataDiskHealth({
    dbPath: '/isolated/data/fleet.db', config: { alertsEnabled: enabled }, clientEvidenceMinFreeBytes,
    statePath, log: { error: message => errors.push(message), warn: message => errors.push(message) },
    now: () => new Date('2026-01-01T00:00:00Z'),
    measure: async p => { paths.push(p); if (fail) throw new Error('/secret/path: EIO'); return { bavail: free, bsize: 1, blocks: totalBytes } },
    sendChat: async payload => {
      sent.push(payload)
      if (failSend) throw new Error('unconfirmed insert')
      if (nobodyOnCall) throw new Error(`No recipients matched: "${APP_LANE_ADDRESS}"`)
    },
  })
  return { monitor, sent, paths, errors, statePath, free: n => { free = n }, fail: b => { fail = b } }
}

test('evidence warning uses the store floor and one alert survives flapping and restart', async () => {
  const store = createClientEvidenceStore({ baseDir: configDir, minFreeBytes: 20 * GiB })
  const options = { clientEvidenceMinFreeBytes: store.snapshot().minFreeBytes }
  const f = fixture(options)
  // At the threshold is not below it; recovery inside the margin cannot re-arm.
  for (const free of [24 * GiB, 22 * GiB]) { f.free(free); await f.monitor.check() }
  assert.equal(f.sent.length, 0)
  for (const free of [22 * GiB - 1, 22.5 * GiB, 21 * GiB, 23 * GiB - 1, 21.5 * GiB]) {
    f.free(free); await f.monitor.check()
  }
  assert.equal(f.sent.length, 1)
  const warning = f.sent[0]
  assert.equal(warning.to, APP_LANE_ADDRESS)
  assert.equal(warning.metadata.thresholdBytes, 22 * GiB)
  assert.match(warning.message, /22 GiB.*20 GiB.*23 GiB/)
  assert.match(warning.message, /2026-01-01T00:00:00.000Z/)
  assert.equal(JSON.parse(await readFile(f.statePath, 'utf8')).evidenceWarningArmed, false)
  const restarted = fixture({ ...options, statePath: f.statePath })
  restarted.free(22.5 * GiB); await restarted.monitor.check()
  restarted.fail(true); await restarted.monitor.check(); restarted.fail(false)
  restarted.free(21 * GiB); await restarted.monitor.check()
  assert.equal(restarted.sent.length, 0)
  restarted.free(23 * GiB); await restarted.monitor.check()
  const recovered = fixture({ ...options, statePath: f.statePath })
  recovered.free(21 * GiB); await recovered.monitor.check()
  assert.equal(recovered.sent.length, 1, 'full recovery persists and permits the next episode')
})

test('browser recording override preserves the legacy warning and enforces the recording floor', async t => {
  const env = { ...process.env, TLDA_CLIENT_EVIDENCE_MIN_FREE_BYTES: String(20 * GiB) }
  delete env.TLDA_BROWSER_RECORDING_MIN_FREE_BYTES
  t.mock.property(process, 'env', env)
  const legacy = await import('./client-evidence-store.mjs?legacy')
  assert.equal(legacy.createClientEvidenceStore({ baseDir: configDir }).snapshot().minFreeBytes, 20 * GiB)

  env.TLDA_BROWSER_RECORDING_MIN_FREE_BYTES = String(15 * GiB)
  const overridden = await import('./client-evidence-store.mjs?override')
  const f = fixture({ clientEvidenceMinFreeBytes: overridden.DEFAULT_MIN_FREE_BYTES })
  f.free(21 * GiB)
  await f.monitor.check()
  assert.equal(f.sent[0]?.metadata.thresholdBytes, 22 * GiB)

  let free = 16 * GiB, clock = Date.now()
  const store = overridden.createClientEvidenceStore({ baseDir: configDir, now: () => clock,
    fs: { ...await import('node:fs/promises'), statfs: async () => ({ bavail: free, bsize: 1 }) } })
  assert.equal(store.snapshot().minFreeBytes, 15 * GiB)
  for (const audience of ['human', 'agent']) {
    const entry = { audience, at: new Date(), text: 'test' }
    clock += 30_000
    free = 16 * GiB
    await store.appendLive(entry)
    clock += 30_000
    free = 15 * GiB - 1
    await assert.rejects(store.appendLive(entry), /keeps at least/)
  }
})

test('evidence warning follows a non-default floor', async () => {
  const f = fixture({ clientEvidenceMinFreeBytes: 30 * GiB })
  f.free(32 * GiB); await f.monitor.check()
  assert.equal(f.sent.length, 0)
  f.free(31 * GiB); await f.monitor.check()
  assert.equal(f.sent[0]?.metadata.thresholdBytes, 32 * GiB)
})

test('old latch files preserve 10/5 GB episodes and arm the new warning once', async () => {
  const f = fixture({ clientEvidenceMinFreeBytes: 20 * GiB })
  await writeFile(f.statePath, JSON.stringify({ version: 1, armed: [] }))
  f.free(4e9); await f.monitor.check()
  assert.deepEqual(f.sent.map(p => p.metadata.thresholdBytes), [22 * GiB])
  const saved = JSON.parse(await readFile(f.statePath, 'utf8'))
  assert.deepEqual(saved, { version: 1, armed: [], evidenceWarningArmed: false })
  const restarted = fixture({ clientEvidenceMinFreeBytes: 20 * GiB, statePath: f.statePath })
  restarted.free(4e9); await restarted.monitor.check()
  assert.equal(restarted.sent.length, 0)
})

test('early warning preserves disabled, uncertain-send and unwritable-latch behavior', async () => {
  const options = { clientEvidenceMinFreeBytes: 20 * GiB }
  const disabled = fixture({ ...options, enabled: false })
  disabled.free(21 * GiB); await disabled.monitor.check()
  assert.equal(disabled.sent.length, 0)
  const failed = fixture({ ...options, failSend: true })
  failed.free(21 * GiB); await failed.monitor.check()
  assert.equal(failed.sent.length, 1)
  assert.equal(failed.monitor.snapshot().lastAlert.status, 'unconfirmed')
  const restarted = fixture({ ...options, statePath: failed.statePath })
  restarted.free(21 * GiB); await restarted.monitor.check()
  assert.equal(restarted.sent.length, 0)
  const unwritable = fixture(options)
  unwritable.free(24 * GiB); await unwritable.monitor.check()
  await mkdir(unwritable.statePath)
  unwritable.free(21 * GiB); await unwritable.monitor.check()
  assert.equal(unwritable.sent.length, 0)
  assert.equal(unwritable.monitor.snapshot().lastAlert.status, 'state-unavailable')
})

test('a small volume scales the decimal thresholds to 10% and 5% of its size', async () => {
  // A fresh 10 GB volume is not low; 1 GB and 0.5 GB free are the crossings.
  // (This fixture's evidence warning sits at 2 GiB and is left out below.)
  const f = fixture({ totalBytes: 10e9 })
  const decimal = () => f.sent.filter(p => p.metadata.thresholdBytes !== 2 * GiB)
  for (const free of [9.5e9, 3e9, 1.5e9]) { f.free(free); await f.monitor.check() }
  assert.equal(decimal().length, 0)
  for (const free of [0.9e9, 0.4e9, 1.1e9, 0.9e9]) { f.free(free); await f.monitor.check() }
  assert.deepEqual(decimal().map(p => p.metadata.thresholdBytes), [1e9, 0.5e9, 1e9])
  assert.match(decimal()[0].message, /^Server-data disk space below 1\.00 GB \(10% of this 10\.0 GB volume, in place of 10 GB\):/)
  // A volume of 100 GB or more keeps the fixed values.
  const large = fixture({ totalBytes: 460e9 })
  large.free(9e9); await large.monitor.check()
  assert.deepEqual(large.sent.map(p => p.metadata.thresholdBytes), [10e9])
  assert.match(large.sent[0].message, /^Server-data disk space below 10 GB:/)
})

test('early warning and lower thresholds remain independent in the same episode', async () => {
  const f = fixture({ clientEvidenceMinFreeBytes: 20 * GiB })
  for (const free of [21 * GiB, 9e9, 4e9, 11e9, 4e9]) { f.free(free); await f.monitor.check() }
  assert.deepEqual(f.sent.map(p => p.metadata.thresholdBytes), [22 * GiB, 10e9, 5e9, 10e9, 5e9])
  assert.match(f.sent[1].message, /^Server-data disk space below 10 GB:/)
  assert.match(f.sent[2].message, /^Server-data disk space below 5 GB:/)
})

test('missing floor or invalid saved early-warning latch cannot silently disable warning', async () => {
  for (const clientEvidenceMinFreeBytes of [undefined, NaN, -1, Infinity, '20']) {
    assert.throws(() => createDataDiskHealth({ dbPath: '/unused', clientEvidenceMinFreeBytes }), /floor is required/)
  }
  const f = fixture({ clientEvidenceMinFreeBytes: 20 * GiB })
  await writeFile(f.statePath, JSON.stringify({ version: 1, armed: [], evidenceWarningArmed: 'false' }))
  f.free(21 * GiB); await f.monitor.check()
  assert.equal(f.sent.length, 0)
  assert.equal(f.monitor.snapshot().lastAlert.status, 'state-unavailable')
})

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
  assert.ok(f.sent.every(p => p.from === 'fleet:tlda' && p.to === APP_LANE_ADDRESS), 'one message to the on-call label, excluding humans and bots')
})

test('with nobody on call the crossing is latched and shown, not reported as sent', async () => {
  const f = fixture({ nobodyOnCall: true }); f.free(9e9)
  await f.monitor.check()
  assert.equal(f.monitor.snapshot().lastAlert.status, 'no-recipient')
  assert.match(f.errors.join('\n'), /nobody holds on-call/)
})

test('first startup below both thresholds alerts immediately; restarts preserve that episode', async () => {
  const first = fixture(); first.free(4e9)
  first.monitor.start(); first.monitor.start(); await first.monitor.check()
  await first.monitor.check(); first.monitor.stop()
  assert.equal(first.sent.length, 2)
  const restarted = fixture({ statePath: first.statePath }); restarted.free(4e9)
  await restarted.monitor.check()
  assert.equal(restarted.sent.length, 0, 'the same low-space episode does not re-alert after restart')
  restarted.free(11e9); await restarted.monitor.check(); restarted.monitor.stop()
  const crossing = fixture({ statePath: first.statePath }); crossing.free(4e9)
  await crossing.monitor.check()
  assert.deepEqual(crossing.sent.map(p => p.metadata.thresholdBytes), [10e9, 5e9], 'a persisted recovery rearms the actual next crossing')
})

test('uncertain sends remain latched across restarts', async () => {
  const first = fixture({ failSend: true }); first.free(4e9)
  await first.monitor.check()
  assert.equal(first.sent.length, 2)
  const restarted = fixture({ statePath: first.statePath }); restarted.free(4e9)
  await restarted.monitor.check()
  assert.equal(restarted.sent.length, 0, 'restart does not replay an uncertain attempted alert')
})

test('invalid or unwritable state is visible and cannot produce unlatchable alerts', async () => {
  const invalid = fixture(); invalid.free(4e9)
  await writeFile(invalid.statePath, '{broken')
  await invalid.monitor.check()
  assert.equal(invalid.sent.length, 0)
  assert.equal(invalid.monitor.snapshot().lastAlert.status, 'state-unavailable')
  assert.equal(invalid.errors.length, 1)
  const unwritable = fixture()
  await unwritable.monitor.check() // Restore the absent state while above thresholds.
  await mkdir(unwritable.statePath) // A directory cannot be replaced by the state file.
  unwritable.free(4e9); await unwritable.monitor.check()
  assert.equal(unwritable.sent.length, 0)
  assert.equal(unwritable.monitor.snapshot().lastAlert.status, 'state-unavailable')
  await rm(unwritable.statePath, { recursive: true })
  await unwritable.monitor.check()
  assert.equal(unwritable.sent.length, 2, 'failed persistence did not falsely latch in-memory state')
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

test('alerts are on unless switched off; invalid metrics and configuration fail safely', async () => {
  assert.deepEqual(diskHealthConfig(), { intervalMs: 60_000, alertsEnabled: true })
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
    const monitor = createDataDiskHealth({ dbPath: store.resolvedDbPath, clientEvidenceMinFreeBytes: 0 })
    await monitor.check()
    const disk = monitor.snapshot()
    assert.equal(disk.status, 'ok')
    assert.ok(disk.totalBytes >= disk.freeBytes)
    assert.ok(disk.totalBytes > 0)
  } finally { await store.close() }
})
