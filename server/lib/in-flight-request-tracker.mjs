import { performance } from 'node:perf_hooks'

const REPORT_AFTER_MS = 10_000
const REPORT_INTERVAL_MS = 10_000

function isTrackedPath(path) {
  return path.startsWith('/api/projects') || path.startsWith('/docs/')
}

export function createInFlightRequestTracker({ now = () => performance.now(), warn = message => console.warn(message) } = {}) {
  const inFlight = new Set()
  let lastWarningAt = 0

  function start(req, res) {
    if (!isTrackedPath(req.path)) return

    const request = {
      method: req.method,
      path: req.path,
      startedAt: now(),
    }
    inFlight.add(request)

    const remove = () => {
      inFlight.delete(request)
      res.off('finish', remove)
      res.off('close', remove)
    }
    res.once('finish', remove)
    res.once('close', remove)
  }

  function tick() {
    const currentTime = now()
    if (currentTime - lastWarningAt < REPORT_INTERVAL_MS) return

    for (const request of inFlight) {
      const age = currentTime - request.startedAt
      if (age < REPORT_AFTER_MS) continue

      lastWarningAt = currentTime
      warn(`[http-in-flight] ${request.method} ${request.path} age=${Math.round(age)}ms`)
      return
    }
  }

  return { start, tick }
}
