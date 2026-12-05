import { readFile, statfs } from 'node:fs/promises'
import { atomicWriteAsync } from '../../shared/atomic-write.mjs'
import { diskHealthConfig } from '../../shared/daemon-config-schema.mjs'
import { APP_LANE_ADDRESS, APP_LANE_LABEL } from './build-card-recipients.mjs'
export { diskHealthConfig }

// One async filesystem query per tick. Crossing state belongs beside the opened
// database, so a server restart does not turn the same low-space episode into a
// new warning. It records attempted sends, including their uncertain outcomes.
export function createDataDiskHealth({ dbPath, config, clientEvidenceMinFreeBytes, sendChat, measure = statfs, now = () => new Date(), statePath = `${dbPath}.disk-health.json`, log = console }) {
  const { intervalMs, alertsEnabled } = diskHealthConfig(config)
  const GiB = 1024 ** 3
  if (!Number.isFinite(clientEvidenceMinFreeBytes) || clientEvidenceMinFreeBytes < 0) throw new Error('client evidence disk floor is required')
  const evidenceThreshold = clientEvidenceMinFreeBytes + 2 * GiB
  const legacyThresholds = [10_000_000_000, 5_000_000_000] // decimal GB
  // Each decimal threshold is also capped at a share of the volume (10% and
  // 5%), so a fresh 10 GB volume is not already below its 10 GB threshold.
  // A volume of 100 GB or more keeps the fixed values. The key stays the fixed
  // value, which is what the crossing state persists.
  const volumeShare = { [10_000_000_000]: 0.10, [5_000_000_000]: 0.05 }
  const thresholds = [
    { key: 'evidence', bytes: () => evidenceThreshold, recovered: free => free >= evidenceThreshold + GiB },
    ...legacyThresholds.map(key => {
      const bytes = total => Math.min(key, Math.floor(total * volumeShare[key]))
      return { key, bytes, recovered: (free, total) => free > bytes(total) }
    }),
  ]
  let armed = new Set(thresholds.map(threshold => threshold.key))
  let restored = false
  let snapshot = { volume: 'server-data', status: 'pending', freeBytes: null, totalBytes: null, observedAt: null }
  let timer = null
  let running = null
  let stopped = false
  let lastAlert = null
  async function restore() {
    if (restored) return
    let saved
    try { saved = JSON.parse(await readFile(statePath, 'utf8')) } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (saved !== undefined) {
      if (!saved || saved.version !== 1 || !Array.isArray(saved.armed)
        || saved.armed.some(value => !legacyThresholds.includes(value))
        || (saved.evidenceWarningArmed !== undefined && typeof saved.evidenceWarningArmed !== 'boolean')
        || new Set(saved.armed).size !== saved.armed.length) throw new Error('invalid disk-health crossing state')
      armed = new Set(saved.armed)
      // Existing state predates the early warning; keep its lower latches and
      // arm the new warning. Thereafter this same file carries all three.
      if (saved.evidenceWarningArmed !== false) armed.add('evidence')
    }
    restored = true
  }
  async function persist(next) {
    await atomicWriteAsync(statePath, JSON.stringify({ version: 1, armed: [...next].filter(key => key !== 'evidence'), evidenceWarningArmed: next.has('evidence') }) + '\n')
    armed = next
  }
  async function sample() {
    const observedAt = now().toISOString()
    try {
      const fs = await measure(dbPath)
      const freeBytes = fs.bavail * fs.bsize
      const totalBytes = fs.blocks * fs.bsize
      if (!Number.isSafeInteger(freeBytes) || !Number.isSafeInteger(totalBytes)
        || freeBytes < 0 || totalBytes <= 0 || freeBytes > totalBytes) throw new Error('invalid measurement')
      snapshot = { volume: 'server-data', status: 'ok', freeBytes, totalBytes, observedAt }
    } catch {
      // Do not expose syscall errors (which can include absolute paths), or
      // treat unavailable measurements as recovery or zero free space.
      snapshot = { volume: 'server-data', status: 'unavailable', freeBytes: null, totalBytes: null, observedAt }
      return
    }
    try {
      await restore()
      const rearmed = new Set(armed)
      for (const threshold of thresholds) if (threshold.recovered(snapshot.freeBytes, snapshot.totalBytes)) rearmed.add(threshold.key)
      if (rearmed.size !== armed.size) await persist(rearmed)
    } catch (error) {
      log.error(`[disk-health] Crossing state unavailable at ${observedAt}: ${error.message}`)
      lastAlert = { observedAt, status: 'state-unavailable' }
      return
    }
    for (const { key, bytes } of thresholds) {
      const thresholdBytes = bytes(snapshot.totalBytes)
      if (snapshot.freeBytes >= thresholdBytes) continue
      if (!alertsEnabled || !armed.has(key) || stopped) continue
      const next = new Set(armed)
      next.delete(key)
      try { await persist(next) } catch (error) {
        log.error(`[disk-health] Crossing state could not be saved at ${observedAt}: ${error.message}`)
        lastAlert = { thresholdBytes, observedAt, status: 'state-unavailable' }
        return // Do not send when the restart-safe latch could not be written.
      }
      const observation = snapshot
      const label = key === 'evidence'
        ? `${thresholdBytes / GiB} GiB (warning baseline ${clientEvidenceMinFreeBytes / GiB} GiB; re-arms at ${(thresholdBytes + GiB) / GiB} GiB)`
        : thresholdBytes === key ? `${key / 1e9} GB` : `${(thresholdBytes / 1e9).toFixed(2)} GB (${volumeShare[key] * 100}% of this ${(observation.totalBytes / 1e9).toFixed(1)} GB volume, in place of ${key / 1e9} GB)`
      const message = `Server-data disk space below ${label}: ${observation.freeBytes} bytes available of ${observation.totalBytes} at ${observation.observedAt}.`
      try {
        await sendChat({ from: 'fleet:tlda', to: APP_LANE_ADDRESS, message, metadata: { type: 'disk_space_warning', thresholdBytes, ...observation } })
        lastAlert = { thresholdBytes, observedAt, status: 'accepted' }
      } catch (error) {
        const nobody = /No recipients matched/.test(error?.message || '')
        if (nobody) log.warn(`[disk-health] nobody holds ${APP_LANE_LABEL}; not sent: ${message}`)
        lastAlert = { thresholdBytes, observedAt, status: nobody ? 'no-recipient' : 'unconfirmed' }
      }
    }
  }
  function check() {
    if (!running) running = sample().finally(() => { running = null })
    return running
  }
  function start() {
    if (timer || stopped) return
    void check()
    timer = setInterval(() => { void check() }, intervalMs)
    timer.unref?.()
  }
  return {
    snapshot: () => ({ ...snapshot, lastAlert: lastAlert && { ...lastAlert } }), check, start,
    stop() { stopped = true; clearInterval(timer); timer = null },
  }
}
