import { readFile, statfs } from 'node:fs/promises'
import { atomicWriteAsync } from '../../shared/atomic-write.mjs'
import { diskHealthConfig } from '../../shared/daemon-config-schema.mjs'
export { diskHealthConfig }

// One async filesystem query per tick. Crossing state belongs beside the opened
// database, so a server restart does not turn the same low-space episode into a
// new warning. It records attempted sends, including their uncertain outcomes.
export function createDataDiskHealth({ dbPath, config, sendChat, appLane, measure = statfs, now = () => new Date(), statePath = `${dbPath}.disk-health.json`, log = console }) {
  const { intervalMs, alertsEnabled } = diskHealthConfig(config)
  const thresholds = [10_000_000_000, 5_000_000_000] // decimal GB
  let armed = new Set(thresholds)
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
        || saved.armed.some(value => !thresholds.includes(value))
        || new Set(saved.armed).size !== saved.armed.length) throw new Error('invalid disk-health crossing state')
      armed = new Set(saved.armed)
    }
    restored = true
  }
  async function persist(next) {
    await atomicWriteAsync(statePath, JSON.stringify({ version: 1, armed: [...next] }) + '\n')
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
      for (const thresholdBytes of thresholds) if (snapshot.freeBytes > thresholdBytes) rearmed.add(thresholdBytes)
      if (rearmed.size !== armed.size) await persist(rearmed)
    } catch (error) {
      log.error(`[disk-health] Crossing state unavailable at ${observedAt}: ${error.message}`)
      lastAlert = { observedAt, status: 'state-unavailable' }
      return
    }
    for (const thresholdBytes of thresholds) {
      if (snapshot.freeBytes >= thresholdBytes) continue
      if (!alertsEnabled || !armed.has(thresholdBytes) || stopped) continue
      const next = new Set(armed)
      next.delete(thresholdBytes)
      try { await persist(next) } catch (error) {
        log.error(`[disk-health] Crossing state could not be saved at ${observedAt}: ${error.message}`)
        lastAlert = { thresholdBytes, observedAt, status: 'state-unavailable' }
        return // Do not send when the restart-safe latch could not be written.
      }
      const observation = snapshot
      const message = `Server-data disk space below ${thresholdBytes / 1e9} GB: ${observation.freeBytes} bytes available of ${observation.totalBytes} at ${observation.observedAt}.`
      try {
        const recipients = await appLane()
        if (!recipients.length) {
          log.warn(`[disk-health] no on-call holder to tell: ${message}`)
          lastAlert = { thresholdBytes, observedAt, status: 'no-recipient' }
        } else {
          for (const to of recipients) {
            await sendChat({ from: 'fleet:tlda', to, message, metadata: { type: 'disk_space_warning', thresholdBytes, ...observation } })
          }
          lastAlert = { thresholdBytes, observedAt, status: 'accepted' }
        }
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
