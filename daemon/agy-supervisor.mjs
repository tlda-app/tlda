import { agyActivityTick } from '../agent-runtime/agy-activity.mjs'

export function createAgySupervisor({
  log,
  getAgents,
  bufferActivity,
  indexEntries,
  isNoise,
  activityMs = 3000,
  home,
  transcriptPathAllowed,
}) {
  const activityLastSeen = new Map()
  let activityInterval = null

  function startActivityPolling() {
    if (activityInterval) return
    activityInterval = setInterval(() => {
      agyActivityTick(getAgents(), {
        bufferActivity,
        indexEntries,
        log,
        lastSeen: activityLastSeen,
        isNoise,
        home,
        transcriptPathAllowed,
      })
    }, activityMs)
  }

  return {
    startActivityPolling,
  }
}
