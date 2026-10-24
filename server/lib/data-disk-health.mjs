import { statfs } from 'node:fs/promises'
import { diskHealthConfig } from '../../shared/daemon-config-schema.mjs'
export { diskHealthConfig }

// One async filesystem query per tick, no directory scan or persisted state.
export function createDataDiskHealth({ dbPath, config, sendChat, measure = statfs, now = () => new Date() }) {
  const { intervalMs, alertsEnabled } = diskHealthConfig(config)
  const thresholds = [10_000_000_000, 5_000_000_000] // decimal GB
  const armed = new Set(thresholds)
  let snapshot = { volume: 'server-data', status: 'pending', freeBytes: null, totalBytes: null, observedAt: null }
  let timer = null
  let running = null
  let stopped = false
  let lastAlert = null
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
    for (const thresholdBytes of thresholds) {
      if (snapshot.freeBytes > thresholdBytes) armed.add(thresholdBytes)
      if (snapshot.freeBytes >= thresholdBytes) continue
      if (!alertsEnabled || !armed.has(thresholdBytes) || stopped) continue
      armed.delete(thresholdBytes) // latch before send, including uncertain failures
      const observation = snapshot
      try {
        await sendChat({
          from: 'fleet:tlda', to: 'app-owner-night | chief-mini-opus',
          message: `Server-data disk space below ${thresholdBytes / 1e9} GB: ${observation.freeBytes} bytes available of ${observation.totalBytes} at ${observation.observedAt}.`,
          metadata: { type: 'disk_space_warning', thresholdBytes, ...observation },
        })
        lastAlert = { thresholdBytes, observedAt, status: 'accepted' }
      } catch {
        lastAlert = { thresholdBytes, observedAt, status: 'unconfirmed' }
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
