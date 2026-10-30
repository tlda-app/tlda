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

  function startActivityPolling() {
    if (activityInterval) return
    activityInterval = setInterval(() => {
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
    }, activityMs)
  }

  // The same question the Claude ingestor answers with inspectIdleEvidence,
  // asked of the conversation store this supervisor reads. It shares the tick's
  // cursor, so "caught up" means what the tick has actually consumed.
  function inspectIdleEvidence(agentId) {
    const agent = getAgents().find(row => row.id === agentId)
    return agyIdleEvidence(agent, { lastSeen: activityLastSeen, home, transcriptPathAllowed })
  }

  return {
    startActivityPolling,
    inspectIdleEvidence,
  }
}
