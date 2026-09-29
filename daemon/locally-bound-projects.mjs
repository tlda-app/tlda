// Locally-bound project metadata, one GET per binding.
//
// A project whose GET fails is omitted from the returned list — and that
// omission used to be silent locally: the only trace was a `daemon-warning`
// message sent over the same WebSocket that may be down. Measured 2026-09-29:
// qtm285-book's metadata never loaded across three welcomes and nothing local
// said so. The failure now also logs where the daemon runs.
export async function loadLocallyBoundProjects({ boundProjectNames, fetchProject, sendWarning, log }) {
  const loaded = []
  for (const name of boundProjectNames()) {
    try {
      loaded.push(await fetchProject(name))
    } catch (error) {
      const message = `Linked project metadata is unavailable for ${name}: ${error.message}`
      log.warn(message)
      sendWarning({
        type: 'daemon-warning',
        warning: 'linked-project-metadata-unavailable',
        severity: 'error',
        project: name,
        message,
      })
    }
  }
  return loaded
}
