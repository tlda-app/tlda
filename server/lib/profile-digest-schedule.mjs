// Once a day, off-peak, summarize the human audience's browser profiles and
// send the digest to the app lane.
//
// Every UTC day before today that has raw windows and no digest yet is
// aggregated, oldest first, each in its own `nice`d child process so the
// server's event loop never carries the work (a day is ~20-50 s of CPU). The
// digest of the newest day aggregated is sent. A digest file is what lets the
// evidence store prune that day's raw windows, so a day is never pruned before
// it is summarized.

import { execFile } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { clientEvidenceDirFor, clientProfileDigestDir } from './client-evidence-store.mjs'

const DAY = /^(\d{4}-\d{2}-\d{2})T/

/** UTC days before `today` with raw windows and no digest, oldest first. */
export async function daysToSummarize({ baseDir, audience = 'human', today }) {
  const raw = new Set()
  for (const name of await readdir(join(clientEvidenceDirFor(baseDir), audience)).catch(() => [])) {
    const m = name.endsWith('.cpuprofile') && name.match(DAY)
    if (m && m[1] < today) raw.add(m[1])
  }
  const done = new Set((await readdir(clientProfileDigestDir(baseDir, audience)).catch(() => [])).map(n => n.slice(0, 10)))
  return [...raw].filter(d => !done.has(d)).sort()
}

/** Milliseconds from `now` to the next local `hour:minute`. */
export function msUntil(now, hour, minute = 0) {
  const next = new Date(now)
  next.setHours(hour, minute, 0, 0)
  if (next <= now) next.setDate(next.getDate() + 1)
  return next - now
}

function runDigestChild({ script, baseDir, day, repo }) {
  return new Promise((resolve, reject) => {
    execFile('nice', ['-n', '19', process.execPath, script, '--base', baseDir, '--day', day, '--repo', repo],
      { maxBuffer: 4 * 1024 * 1024, timeout: 30 * 60_000 }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(new Error(`profile digest for ${day} failed: ${error.message}${stderr ? `; stderr: ${String(stderr).slice(-800)}` : ''}`), { day }))
        else resolve(String(stdout))
      })
  })
}

/**
 * @param {object} o
 * @param {string} o.baseDir     the server's config directory (holds client-evidence/ and source-maps/)
 * @param {string} o.repo        the checkout, for naming functions by their source at a build
 * @param {string} o.script      bin/client-profile-digest.mjs
 * @param {(text: string, metadata: object) => Promise<unknown>} o.send   delivery of the digest
 * @param {number} [o.hour]      local hour to run (default 5:30, before the teaching day)
 */
export function startProfileDigestSchedule({ baseDir, repo, script, send, onDigest, hour = 5, minute = 30, run = runDigestChild, now = () => new Date(), log = console }) {
  let timer = null
  let running = null
  const status = { lastRunAt: null, lastDays: [], lastError: null, nextRunAt: null }

  async function runOnce() {
    if (running) return running
    running = (async () => {
      const today = now().toISOString().slice(0, 10)
      const days = await daysToSummarize({ baseDir, today })
      status.lastRunAt = now().toISOString()
      status.lastDays = []
      let digest = null
      for (const day of days) {
        try {
          digest = await run({ script, baseDir, day, repo })
          status.lastDays.push(day)
        } catch (error) {
          status.lastError = error.message
          log.warn?.(`[profile-digest] ${error.message}`)
        }
      }
      if (status.lastDays.length > 0 && onDigest) {
        try {
          await onDigest(status.lastDays)
        } catch (error) {
          log.warn?.(`[profile-digest] post-digest trim failed: ${error.message}`)
        }
      }
      if (digest) await send(digest.trim(), { type: 'profile_digest', days: status.lastDays })
      return status.lastDays
    })().finally(() => { running = null })
    return running
  }

  function arm() {
    const wait = msUntil(now(), hour, minute)
    status.nextRunAt = new Date(now().getTime() + wait).toISOString()
    timer = setTimeout(() => { runOnce().catch(error => { status.lastError = error.message }).finally(arm) }, wait)
    timer.unref?.()
  }
  arm()
  return { runOnce, status: () => ({ ...status }), stop: () => { if (timer) clearTimeout(timer) } }
}
