// Locally-bound project metadata, one GET per binding.
//
// A project whose GET fails is omitted from the returned list — and that
// omission used to be silent locally: the only trace was a `daemon-warning`
// message sent over the same WebSocket that may be down. Measured 2026-09-29:
// qtm285-book's metadata never loaded across three welcomes and nothing local
// said so. The failure now also logs where the daemon runs.
//
// Bounded, not queued: requests run in chunks of `concurrency` with a
// per-request `timeoutMs`, so a sick server costs at most one timeout per
// chunk instead of an unbounded sequential stall (measured 105s across 155
// bindings on one welcome). Only a confirmed HTTP/2 session retirement
// permits a second GET, inside the same deadline and concurrency slot.
export async function loadLocallyBoundProjects({ boundProjectNames, fetchProject, waitForMetadataRetry, sendWarning, log, timeoutMs = 10000, concurrency = 10 }) {
  const names = boundProjectNames()
  const loaded = []
  async function readMetadata(name, signal) {
    try {
      return await fetchProject(name, { signal })
    } catch (error) {
      if (!(await waitForMetadataRetry?.(error, signal))) throw error
      return fetchProject(name, { signal })
    }
  }
  const fetchOne = async name => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)
    try {
      return await readMetadata(name, controller.signal)
    } catch (error) {
      const reason = error?.name === 'AbortError' ? `timed out after ${timeoutMs}ms` : error.message
      const message = `Linked project metadata is unavailable for ${name}: ${reason}`
      log.warn(message)
      sendWarning({
        type: 'daemon-warning',
        warning: 'linked-project-metadata-unavailable',
        severity: 'error',
        project: name,
        message,
      })
      return null
    } finally {
      clearTimeout(timer)
    }
  }
  for (let index = 0; index < names.length; index += concurrency) {
    const chunk = await Promise.all(names.slice(index, index + concurrency).map(fetchOne))
    for (const project of chunk) if (project) loaded.push(project)
  }
  return loaded
}
