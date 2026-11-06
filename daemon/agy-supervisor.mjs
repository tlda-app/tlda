import { agyActivityTick, agyIdleEvidence } from '../agent-runtime/agy-activity.mjs'

export function createAgySupervisor({
  log,
  getAgents,
  bufferActivity,
  indexEntries,
  submitStatus,
  isNoise,
  activityMs = 3000,
  home,
  transcriptPathAllowed,
}) {
  const activityLastSeen = new Map()
  let activityInterval = null

  function runActivityTick() {
    agyActivityTick(getAgents(), {
      bufferActivity,
      indexEntries,
      submitStatus,
      log,
      lastSeen: activityLastSeen,
      isNoise,
      home,
      transcriptPathAllowed,
    })
  }

  function startActivityPolling() {
    if (activityInterval) return
    activityInterval = setInterval(runActivityTick, activityMs)
  }

  function stopActivityPolling() {
    if (activityInterval) {
      clearInterval(activityInterval)
      activityInterval = null
    }
    runActivityTick()
  }

  // The same question the Claude ingestor answers with inspectIdleEvidence,
  // asked of the conversation store this supervisor reads. It shares the tick's
  // cursor, so "caught up" means what the tick has actually consumed. Flush
  // any newly settled steps first so a turn that finished between 3s ticks
  // emits its final prose/status before idle evidence is evaluated.
  function inspectIdleEvidence(agentId) {
    runActivityTick()
    const agent = getAgents().find(row => row.id === agentId)
    return agyIdleEvidence(agent, { lastSeen: activityLastSeen, home, transcriptPathAllowed })
  }

  return {
    startActivityPolling,
    stopActivityPolling,
    flushActivity: runActivityTick,
    inspectIdleEvidence,
  }
}
