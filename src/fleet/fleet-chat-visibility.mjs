import { runtimeStatusName } from '../../shared/fleet-runtime-status.mjs'

// Diagnostic events remain in the agent's history. Observing that agent's
// conversation must not turn its compiler output into the reader's problem.
// This reads event facts, never today's subscriptions or historical addresses.
function eventMetadata(event) {
  let meta = event?.metadata
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta) } catch { meta = null }
  }
  return meta
}

export function isAgentDiagnosticEvent(event) {
  const meta = eventMetadata(event)
  const type = event?.event_type || event?.type
  if (type === 'activity' || event?._activity) {
    return !!(meta?.result?.error || event?._toolResult?.error) ||
      ['error', 'failed'].includes(meta?.status || event?._toolStatus)
  }
  if ((event?.from_id || event?.from) !== 'fleet:tlda') return false
  if (['scratch_build_failed', 'build_unattributed'].includes(meta?.type)) return true
  return meta?.type === 'build_result' && !!(
    meta.buildFailed || meta.mirrorFailed || meta.katexError || meta.runtimeError ||
    meta.errors?.length || meta.warnings?.length || meta.lintFindings?.length
  )
}

export function isChatEventVisible(event, viewerIsHuman = true) {
  return !viewerIsHuman || !isAgentDiagnosticEvent(event)
}

export function visibleChatEvents(events, viewerIsHuman = true) {
  if (!viewerIsHuman) return events
  const callKey = event => {
    const id = event?._toolCallId || eventMetadata(event)?.correlationId
    return id ? JSON.stringify([event?.from_id || event?.from || '', id]) : null
  }
  const failedCalls = new Set(events.filter(isAgentDiagnosticEvent).map(callKey).filter(Boolean))
  // A failed completion must take its start row with it, otherwise the human
  // sees a tool that appears to run forever after its failure was removed.
  return events.filter(event => isChatEventVisible(event) && !failedCalls.has(callKey(event)))
}

// Terminal routing is agent-id -> current durable seat. tmux_session is no
// longer server roster truth, so requiring it hides valid awake terminals.
// Hibernation does NOT hide the terminal: a hibernating agent's pane still
// exists and is exactly what the user needs to inspect when something is
// stuck (Skip, 7/17: "there is a terminal hover so that I can see the
// terminal because shit breaks sometimes").
export function isTerminalAvailableForAgent(agent) {
  const status = runtimeStatusName(agent)
  return !!agent?.id && !agent?.dead && status !== 'shell'
}
