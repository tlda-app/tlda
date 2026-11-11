// Always-on sampling profiler for a Node process.
//
// Samples continuously in rolling windows and writes every window to disk as a
// optionally gzip-compressed `.cpuprofile` file. Nothing is filtered, ranked or summarized: V8's
// `Profiler.stop()` already returns the `.cpuprofile` shape, so the profile is
// written through unchanged and speedscope, profview and Chrome DevTools open it
// after decompression.
//
// The server keeps every window for fourteen days; other callers may bound the
// file count. Oldest windows are deleted first. A window is
// not required to be interesting to survive — the question this answers is
// "where did the time go during a working session", which needs the quiet windows
// too.
//
// V8's CPU profiler samples on its own thread, not the JS thread, so frames from
// inside a stall are recorded as they happen and only the disk write waits for
// the loop.
//
// That is true of SAMPLING and was false of the window roll, which used to stop
// the profiler and start it again. Starting it is what costs: see
// `profile-window-rotator.mjs`, which now owns the roll and keeps a profile open
// across it. The sampler is started once and never turned off.
//
// Distinct from `lag-profiler.mjs`, which keeps a slice around an event-loop
// stall and discards the rest. That one is supplemental; this one is the profile.

import { Session } from 'node:inspector'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import { createProfileWindowRotator } from './profile-window-rotator.mjs'

const FILE_PREFIX = 'profile-'
const FILE_SUFFIX = '.cpuprofile'
const compressProfile = promisify(gzip)

/**
 * @param {object} options
 * @param {string} options.dir              where `.cpuprofile` files are written
 * @param {number} [options.windowMs]       length of one retained window
 * @param {number} [options.samplingIntervalUs]
 * @param {number} [options.maxFiles]       how many windows stay on disk
 * @param {object} [options.log]
 * @param {() => number} [options.now]
 */
export function createContinuousProfiler({
  dir,
  windowMs = Number(process.env.TLDA_PROFILER_WINDOW_MS || 10_000),
  samplingIntervalUs = Number(process.env.TLDA_PROFILER_INTERVAL_US || 1000),
  maxFiles = Number(process.env.TLDA_PROFILER_MAX_FILES || 60),
  retentionMs = Infinity,
  compress = false,
  context = () => null,
  log = console,
  now = () => Date.now(),
} = {}) {
  if (!dir) throw new Error('continuous profiler requires a dump directory')

  const session = new Session()
  let running = false
  let windowTimer = null
  let cutting = null
  let files = []
  const stats = { windows: 0, written: 0, failures: 0, lastWriteAt: null, lastError: null }

  const post = (method, params) => new Promise((resolve, reject) => {
    session.post(method, params, (err, result) => (err ? reject(err) : resolve(result)))
  })

  const rotator = createProfileWindowRotator({ session, post, now })

  // Oldest first, so trimming is a slice off the front. The timestamp in the
  // name sorts lexicographically because it is ISO with `:` and `.` replaced.
  async function trim() {
    const cutoff = Number.isFinite(retentionMs)
      ? `${FILE_PREFIX}${new Date(now() - retentionMs).toISOString().replace(/[:.]/g, '-')}` : ''
    while (files.length > 1 && (files.length > maxFiles || files[0] < cutoff)) {
      await rm(join(dir, files[0]), { force: true })
      files.shift()
    }
  }

  async function cutWindow() {
    // Coverage is continuous across the disk write because the next window is
    // already open before this one closes — the rotator never leaves the
    // profiler off, which is what used to make this call expensive.
    const { profile } = await rotator.rotate()
    stats.windows += 1

    const at = new Date(now()).toISOString().replace(/[:.]/g, '-')
    const name = `${FILE_PREFIX}${at}${FILE_SUFFIX}${compress ? '.gz' : ''}`
    const file = join(dir, name)
    try {
      // Written through unchanged: this object IS the `.cpuprofile` format.
      const provenance = context()
      const serialized = JSON.stringify(provenance ? { ...profile, tlda: provenance } : profile)
      await writeFile(file, compress ? await compressProfile(serialized) : serialized)
      if (files.at(-1) !== name) files.push(name)
      stats.written += 1
      stats.lastWriteAt = at
      await trim()
    } catch (e) {
      // A failed write must be visible in the snapshot. A profiler believed to
      // be recording and silently not is worse than one that is off.
      stats.failures += 1
      stats.lastError = e?.message || String(e)
      log.warn?.(`[profiler] failed to write ${file}: ${stats.lastError}`)
    }
  }

  function rollWindow() {
    if (cutting) return cutting
    if (!running) return Promise.resolve()
    cutting = cutWindow().catch(e => {
      stats.failures += 1
      stats.lastError = e?.message || String(e)
      log.warn?.(`[profiler] window roll failed: ${stats.lastError}`)
    }).finally(() => { cutting = null })
    return cutting
  }

  async function start() {
    if (running) throw new Error('continuous profiler already running')
    await mkdir(dir, { recursive: true })
    files = (await readdir(dir)).filter(f => f.startsWith(FILE_PREFIX)
      && (f.endsWith(FILE_SUFFIX) || f.endsWith(`${FILE_SUFFIX}.gz`))).sort()
    session.connect()
    await post('Profiler.enable')
    await post('Profiler.setSamplingInterval', { interval: samplingIntervalUs })
    rotator.open()
    running = true

    windowTimer = setInterval(() => { void rollWindow() }, windowMs)
    windowTimer.unref?.()

    log.warn?.(`[profiler] sampling every ${samplingIntervalUs}us, writing ${windowMs}ms windows to ${dir}, retaining ${retentionMs}ms, gzip=${compress}`)
  }

  async function stop() {
    if (!running) throw new Error('continuous profiler is not running')
    running = false
    clearInterval(windowTimer)
    await cutting
    await rotator.close()
    await post('Profiler.disable')
    session.disconnect()
  }

  return {
    start,
    stop,
    // Close the current window and write it now, instead of waiting for the
    // interval. This is how "give me the profile for what just happened" is
    // answered without stopping the profiler.
    cut: rollWindow,
    snapshot: () => ({ ...stats, running, retainedFiles: files.length, retentionMs, compress, dir }),
  }
}
