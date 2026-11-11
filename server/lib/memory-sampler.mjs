export function startMemorySampler({ log = console, memoryUsage = () => process.memoryUsage(), now = () => new Date() } = {}) {
  const timer = setInterval(() => {
    const { rss, heapUsed } = memoryUsage()
    log.log(`[server-memory] ${JSON.stringify({ at: now().toISOString(), pid: process.pid, rss, heapUsed, unit: 'bytes' })}`)
  }, 60_000)
  timer.unref()
  return () => clearInterval(timer)
}
