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
  yieldControl,
}) {
  const activityLastSeen = new Map()
  let activityInterval = null
  let inFlight = null
  let stopping = null
  const shutdownRead = new AbortController()

  function runActivityTick() {
    if (inFlight) return inFlight
    inFlight = Promise.resolve().then(async () => {
      for (;;) {
        const agents = getAgents().filter(agent => agent?.metadata?.kind === 'agy')
        const signature = JSON.stringify(agents)
        try {
          await agyActivityTick(agents, {
            bufferActivity, indexEntries, submitStatus, log,
            lastSeen: activityLastSeen, isNoise, home, transcriptPathAllowed,
            yieldControl,
            signal: shutdownRead.signal,
            isCurrent: () => signature === JSON.stringify(getAgents().filter(agent => agent?.metadata?.kind === 'agy')),
          })
          return
        } catch (error) {
          if (error.code !== 'AGY_BINDING_CHANGED') throw error
          // A yielded read lost its binding. Retry from the current full
          // roster; it must never publish or advance an old conversation.
        }
      }
    }).finally(() => { inFlight = null })
    return inFlight
  }

  function startActivityPolling() {
    if (activityInterval || stopping) return
    activityInterval = setInterval(() => {
      if (stopping) return
      void runActivityTick().catch(error => log.warn?.(`agy activity sweep failed: ${error.message}`))
    }, activityMs)
  }

  function stopActivityPolling() {
    if (stopping) return stopping
    if (activityInterval) {
      clearInterval(activityInterval)
      activityInterval = null
    }
    const pending = inFlight
    // Cancellation is observed inside the iterator, whose finally closes the
    // database before this promise settles. Racing the sweep against a timer
    // would instead leave it writing after its transport/stores had closed.
    const timeout = setTimeout(() => {
      const error = new Error('Agy final flush exceeded its 2000ms shutdown budget')
      error.code = 'AGY_SHUTDOWN_TIMEOUT'
      shutdownRead.abort(error)
    }, 2000)
    stopping = (async () => {
      try {
        if (pending) await pending
        // Work may have settled after a running sweep took its snapshot.
        // Flush once more before the daemon closes its durable transport.
        await runActivityTick()
      } finally {
        clearTimeout(timeout)
      }
    })()
    return stopping
  }

  // The same question the Claude ingestor answers with inspectIdleEvidence,
  // asked of the conversation store this supervisor reads. It shares the tick's
  // cursor, so "caught up" means what the tick has actually consumed. Flush
  // any newly settled steps first so a turn that finished between 3s ticks
  // emits its final prose/status before idle evidence is evaluated.
  async function inspectIdleEvidence(agentId) {
    await (stopping || runActivityTick())
    const agent = getAgents().find(row => row.id === agentId)
    return agyIdleEvidence(agent, { lastSeen: activityLastSeen, home, transcriptPathAllowed })
  }

  return {
    startActivityPolling,
    stopActivityPolling,
    flushActivity: () => stopping || runActivityTick(),
    inspectIdleEvidence,
  }
}
