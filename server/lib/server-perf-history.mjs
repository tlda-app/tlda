import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createRotatingAppender } from '../../shared/rotating-log.mjs'

/** The existing server perf events on disk as well as in the live ring. */
export function createServerPerfHistory({ dir, log = console }) {
  const file = join(dir, 'server-events.jsonl')
  const append = createRotatingAppender(file, { keep: 'all' })
  const stats = { written: 0, failures: 0, lastError: null }
  const failure = error => {
    stats.failures += 1
    stats.lastError = error.message
    log.error?.(`[server-perf-history] ${file}: ${error.message}`)
  }
  let pending = mkdir(dir, { recursive: true }).catch(failure)
  return {
    record(event) {
      // Capture now; later mutation of a caller's detail must not rewrite history.
      let line
      try { line = JSON.stringify(event) + '\n' } catch (error) {
        failure(error)
        return Promise.resolve()
      }
      pending = pending.then(() => append(line)).then(() => {
        stats.written += 1
      }).catch(failure)
      return pending
    },
    flush: () => pending,
    snapshot: () => ({ ...stats, file }),
  }
}
